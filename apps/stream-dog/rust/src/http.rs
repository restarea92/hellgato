use serde_json::Value;
use std::{
    io::{BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

const MAX_BODY: usize = 2 * 1024 * 1024;
pub fn address(endpoint: &str) -> Result<String, String> {
    let value = endpoint
        .strip_prefix("http://127.0.0.1:")
        .ok_or("Runtime must use numeric loopback HTTP")?;
    if value.is_empty()
        || value.contains('/')
        || value.parse::<u16>().ok().filter(|port| *port > 0).is_none()
    {
        return Err("Invalid runtime endpoint".into());
    }
    Ok(format!("127.0.0.1:{value}"))
}
pub fn request(
    endpoint: &str,
    token: &str,
    action: Option<(&str, &Value)>,
) -> Result<Value, String> {
    let address = address(endpoint)?;
    let mut stream = TcpStream::connect_timeout(
        &address
            .parse::<SocketAddr>()
            .map_err(|error| error.to_string())?,
        Duration::from_secs(2),
    )
    .map_err(|error| error.to_string())?;
    let response_timeout = match action {
        Some(("prepare-host", _)) => Duration::from_secs(120),
        // The package worker allows 30 seconds, then installation refreshes the registry.
        Some(("inspect-package" | "install-package", _)) => Duration::from_secs(60),
        _ => Duration::from_secs(3),
    };
    stream
        .set_read_timeout(Some(response_timeout))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| error.to_string())?;
    let (method, path, body) = match action {
        Some((action, params)) => (
            "POST",
            "/api/command",
            serde_json::to_vec(&serde_json::json!({"action":action,"params":params}))
                .map_err(|error| error.to_string())?,
        ),
        None => ("GET", "/api/state", Vec::new()),
    };
    let header = format!("{method} {path} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {token}\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", body.len());
    let mut encoded = header.into_bytes();
    encoded.extend_from_slice(&body);
    stream
        .write_all(&encoded)
        .map_err(|error| error.to_string())?;
    read_response(stream)
}

fn read_response(stream: impl Read) -> Result<Value, String> {
    let mut reader = BufReader::new(stream);
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        if bytes.len() >= 16 * 1024 {
            return Err("Runtime response headers exceeded their byte limit".into());
        }
        let mut byte = [0];
        reader.read_exact(&mut byte).map_err(|error| {
            format!("Response headers stopped at {} bytes: {error}", bytes.len())
        })?;
        bytes.push(byte[0]);
    }
    let header = String::from_utf8_lossy(&bytes);
    let status = header
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or("Invalid HTTP status")?;
    let lengths: Vec<_> = header
        .lines()
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then_some(value.trim())
        })
        .collect();
    if lengths.len() != 1 {
        return Err("Runtime response requires one content length".into());
    }
    let length = lengths[0]
        .parse::<usize>()
        .map_err(|_| "Invalid response content length")?;
    if length > MAX_BODY {
        return Err("Runtime response exceeded its byte limit".into());
    }
    let mut body = vec![0; length];
    reader
        .read_exact(&mut body)
        .map_err(|error| format!("Incomplete response body: {error}"))?;
    let value: Value = serde_json::from_slice(&body).map_err(|error| error.to_string())?;
    if status != 200 {
        return Err(value["error"]
            .as_str()
            .unwrap_or("Runtime request failed")
            .into());
    }
    Ok(value)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn runtime_endpoints_require_a_numeric_loopback_address_and_a_valid_port() {
        assert_eq!(address("http://127.0.0.1:65535").unwrap(), "127.0.0.1:65535");
        for endpoint in [
            "http://localhost:80",
            "https://127.0.0.1:80",
            "http://192.0.2.1:80",
            "http://127.0.0.1:0",
            "http://127.0.0.1:65536",
            "http://127.0.0.1:80/path",
        ] {
            assert!(address(endpoint).is_err(), "{endpoint}");
        }
    }

    #[test]
    fn a_command_sends_credentials_and_completes_on_a_framed_keep_alive_reply() {
        use std::{io::BufRead, net::TcpListener};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let params = json!({"adapterId":"reader","deviceId":"one"});
        let expected = json!({"action":"connect-device","params":params});
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut headers = (&mut reader).lines().map(Result::unwrap).take_while(|line| !line.is_empty());
            assert_eq!(headers.next().unwrap(), "POST /api/command HTTP/1.1");
            let headers: Vec<_> = headers.collect();
            assert!(headers.iter().any(|line| line == "Authorization: Bearer desktop-token"));
            let length = headers.iter().find_map(|line| line.strip_prefix("Content-Length: ")).unwrap();
            let mut body = vec![0; length.parse().unwrap()];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), expected);
            socket.write_all(b"HTTP/1.1 200 OK\r\ncOnTeNt-LeNgTh: 4\r\n\r\ntrue").unwrap();
            // Keep the response open until the client finishes reading its declared body.
            match socket.read(&mut [0]) {
                Ok(0) => {}
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => {}
                other => panic!("Expected the client to close: {other:?}"),
            }
        });
        assert_eq!(request(&endpoint, "desktop-token", Some(("connect-device", &params))).unwrap(), true);
        server.join().unwrap();
    }

    #[test]
    fn only_one_complete_bounded_json_body_is_accepted() {
        for (headers, body) in [
            ("", "{}"),
            ("Content-Length: 2\r\ncontent-length: 2", "{}"),
            ("Content-Length: 3", "{}"),
            ("Content-Length: 9999999", "{}"),
            ("Content-Length: nope", "{}"),
            ("Content-Length: 4", "oops"),
        ] {
            let reply = format!("HTTP/1.1 200 OK\r\n{headers}\r\n\r\n{body}");
            assert!(read_response(reply.as_bytes()).is_err(), "{headers}");
        }
        let reply = b"HTTP/1.1 409 Conflict\r\nContent-Length: 16\r\n\r\n{\"error\":\"busy\"}";
        assert_eq!(read_response(reply.as_slice()), Err("busy".into()));
    }
}
