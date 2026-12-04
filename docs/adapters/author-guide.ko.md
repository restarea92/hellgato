# 첫 Hellgato 어댑터 만들기

이 예제는 Hellgato 0.5.5의 시뮬레이터를 개인용 8키 어댑터로 패키징한다. 장치 없이 패키징, 설치 전 검사, 검색까지 확인할 수 있다. Windows x64와 Node.js 24를 준비하고 저장소 루트에서 시작한다.

## HGA 하나로 가상 USB 시험하기

[3×3 키와 노브 4개 예제](examples/nine-key.hga)를 내려받는다. PR #108의 USB/IP용 Windows 빌드에서 **어댑터 관리 → .hga 추가 → 추가하고 연결**을 선택한다. 검사 단계에서 모델 이름과 키·노브 수를 확인한다. 설치된 USB/IP 클라이언트가 장치를 가져오면 세션이 시작된다. 가상 기기 조작창을 쓰려면 설정에서 가상 기기를 켜고, 어댑터 관리에서 가상 기기 보기를 연다.

`driver`가 `virtual-usb`인 JSON은 실행 파일 없이 키 행·열, 키 이미지 크기, 노브 수(0–4), 선택적인 터치 스트립 크기를 선언한다. 키는 왼쪽 위부터 행 순서로 번호가 붙는다. 새 모델에는 고유한 어댑터 `id`를 준다. `productId`를 생략하면 Hellgato가 비어 있는 가상 USB ID를 할당한다. 모델 ID와 가상 USB ID는 어댑터 관리에 표시되며 재시작과 업데이트 후에도 유지된다. 같은 모델을 갱신할 때는 `id`를 유지하고 `version`을 올린 뒤 새 HGA를 추가한다. 제거하려면 어댑터 관리에서 해당 모델의 **어댑터 제거 → 제거 확인**을 선택한다. USB/IP가 장치를 가져온 뒤에도 Stream Deck 앱에서 새 모델의 프로필과 동작을 편집하려면 호스트가 해당 모델을 지원해야 한다. 현재 3×3 모델의 Stream Deck 앱 표시는 검증 전이다.

가상 기기 조작창의 배치를 지정하려면 `layout`에 화면 `width`와 `height`, 키 `keys`와 터치 스트립 `strip`의 `[x,y,width,height]`, 노브 `dials`의 `[x,y]` 중심을 지정한다. 키·노브의 배열 순서가 입력 번호다. Stream Deck 편집기는 `geometry`의 키 행·열, 노브 수와 터치 크기를 사용한다.

N4 Pro와 같은 모델을 사용하는 [2×5 키·노브 4개·터치 스트립 예제](examples/ten-key.hga)는 공식 10키 모델을 참조하고 별도의 가상 시리얼을 받는다. 이 경우 `productId`를 생략하고 일치하는 배치를 선언한다.

## 미라박스 공용 통신 DLL 사용하기

N4 호환 기기는 `driver`에 `mirabox-n4-compatible`을 쓰고 실제 USB의 `vendorId`와 `productId`를 정수로 지정한다. `layout`을 생략하면 공용 N4 키·노브·터치 매핑으로 새 가상 USB 모델을 등록한다. 설치된 10키 호스트 모델을 그대로 쓰려면 `"hostTargetRef": "hellgato/mirabox-ten-key"`를 지정한다. 동일한 물리 USB 식별자와 같은 컨트롤 배치를 선언한 프로필은 같은 가상 모델을 공유한다. 각 기기의 연결 시리얼은 별도로 유지된다. 어댑터는 Hellgato가 제공하는 워커와 제조사 통신 DLL을 사용한다.

[미라박스 3×3 매핑 예제](examples/mirabox-grid.hga)는 N4 방식으로 키별 JPEG를 받는 기기에 사용할 수 있는 양식이다. 예제의 물리 USB ID와 매핑은 시험값이다. 기기 사양에서 두 ID와 입출력 코드를 확인하고 교체한다. `keyInputs`와 `keyRegions`는 각 키의 입력 코드와 화면 전송 번호다. `dialInputs`의 각 배열은 노브 하나의 반시계 회전·시계 회전·클릭 코드다. 직접 정의하는 배열은 최대 800×480의 키 화면과 노브 4개를 지원한다. N4 표준 터치 스트립은 기본 N4 매핑에서 쓸 수 있다. 통신 방식이 다른 기기는 아래의 외부 워커 경로를 사용한다.

공식 교체 어댑터는 별도 ID를 사용한다. 공식 어댑터 제작자는 패키지 매니페스트의 `replacesAdapters`에 이전 개인 어댑터 ID를 선언할 수 있다. 해당 기기의 설정에 전환 버튼이 표시된다. 전환할 때는 새 드라이버가 동일한 기기 ID를 검색하고 같은 호스트 모델을 사용해야 한다.

## 미라박스 기기 프로필 공유하기

공용 워커를 사용하는 모델은 아래 JSON을 UTF-8 텍스트 파일 `MyProfile.hga`로 저장해 바로 공유할 수 있다. 컴파일이나 압축은 필요 없다. 이 형식은 프로필 지원 빌드에서 사용할 수 있다. `mirabox-n4`는 기존 N4 호환 모드이고, `mirabox-n4-cn`은 USB ID `6602:1001`에 기존 N4 매핑을 적용하는 실험용 모드다. CN 모델의 실제 키 순서, 펌웨어 통신, 이미지 방향은 실물 확인이 필요하다.

```json
{
  "schemaVersion": 2,
  "kind": "hellgato-device-profile",
  "name": "Mirabox N4 CN",
  "version": "0.1.0",
  "driver": "mirabox-n4-cn"
}
```

ZIP 기반 HGA가 필요하면 같은 JSON을 `work/my-profile/adapter.json`으로 저장한 뒤 저장소 루트에서 패키징한다.

```powershell
node scripts/stream-dog/pack-adapter.mjs work/my-profile work/MyProfile.hga
```

검사 결과의 `safety`가 `data-only`이고 `driver`가 선택한 프리셋인지 확인한다. 프로필에는 매니페스트 하나만 들어간다. 앱은 설치된 공식 미라박스 워커와 통신 DLL을 사용하며, 같은 프리셋을 다시 등록하면 해당 프로필을 갱신한다. 현재 구현은 공식 호스트 모델을 재사용한다. 각 모델을 Stream Deck에 별도 이름으로 등록하는 기능은 후속 작업이다.

## 1. 워커 준비

PowerShell에서 다음 명령을 실행한다.

```powershell
New-Item -ItemType Directory -Force work/my-adapter | Out-Null
Copy-Item adapters/simulator/worker.mjs work/my-adapter/worker.mjs
```

복사한 워커에서 `device.adapterId` 값을 `my-eight-key`로 바꾼다. 내장 시뮬레이터와 구별하기 위해 `device.displayName`도 `My eight-key simulator`로 바꾼다. 워커가 시작할 때 보내는 `ready.adapterId`와 장치 검색 결과의 `adapterId`가 다음 단계의 패키지 ID와 일치해야 한다.

## 2. 메타데이터 작성

아래 내용을 패키지 디렉터리 밖의 `work/my-adapter-metadata.json`에 UTF-8로 저장한다.

```json
{
  "id": "my-eight-key",
  "name": "My eight-key simulator",
  "version": "0.1.0",
  "license": "MIT",
  "platforms": ["win32", "linux", "darwin"],
  "architectures": ["x64", "arm64"],
  "entry": { "command": "@runtime/node", "args": ["${root}/worker.mjs"] },
  "hostTarget": {
    "id": "eight-key-demo",
    "displays": [{ "id": "lcd", "width": 600, "height": 360, "format": "jpeg", "partial": false }],
    "geometry": {
      "rows": 2, "columns": 4, "keyCount": 8, "keyWidth": 96, "keyHeight": 96,
      "encoderCount": 4, "touchWidth": 600, "touchHeight": 80, "productName": "Stream Deck +"
    },
    "config": { "productId": 132, "dockFirmwareVersion": "1.01.016", "childFirmwareVersion": "2.00.026" }
  }
}
```

`hostTarget`은 Stream Deck에 제시하는 가상 장치다. 실제 USB 장치의 VID/PID와 펌웨어 감지는 워커가 맡는다. 자체 워커와 기존 공식 10키 호스트 모델을 함께 쓰려면 프로필 지원 빌드에서 위의 `hostTarget` 객체 전체를 `"hostTargetRef": "hellgato/mirabox-ten-key"`로 교체한다. 호스트 모델과 가상 USB 정보는 설치된 공식 어댑터에서 가져오고, 실제 장치와의 통신은 기존 워커가 담당한다. 설치 화면에는 외부 코드 경고가 표시된다.

0.5.5에서는 개인 HGA가 새 호스트 라인업을 등록할 수 없다. 예를 들어 N4 CN 워커에서 키 10개를 선언해도 Stream Deck에 10키 모델이 자동 등록되지는 않는다.

## 3. 패키징하고 실행 전에 검사

```powershell
node scripts/stream-dog/create-adapter-manifest.mjs work/my-adapter-metadata.json work/my-adapter
node scripts/stream-dog/pack-adapter.mjs work/my-adapter work/MyEightKey-0.1.0.hga
```

첫 명령은 파일별 SHA-256을 포함한 `adapter.json`을 생성한다. 두 번째 명령은 새 HGA를 만들고 검사 결과를 출력한다. 파일을 수정했다면 매니페스트를 다시 생성하고 새 출력 경로를 사용한다.

받은 HGA도 저장소 루트에서 워커를 실행하지 않고 검사할 수 있다.

```powershell
node --input-type=module -e "import {inspectAdapterPackage} from './apps/stream-dog/node/frame-adapter-package.mjs'; console.log(inspectAdapterPackage(process.argv[1]))" work/MyEightKey-0.1.0.hga
```

검사 결과의 `entry.command`와 `entry.args`에서 실행할 워커와 인자를 확인한다. 이 예제의 예상 결과는 `id: 'my-eight-key'`, `dlls: []`, `nativeCode: false`, `safety: 'unverified'`다. 이 HGA에도 실행 가능한 JavaScript가 들어 있다. ZIP 뷰어로 열어 `adapter.json`의 `entry`가 가리키는 `worker.mjs` 원문을 읽을 수 있다. 파일 해시는 검토한 내용과 설치하는 내용이 같은지 확인하는 데 쓴다.

## 4. 설치하고 실물 장치로 확장

어댑터 관리에서 HGA 추가를 선택하고 이름, 버전과 외부 코드 안내를 확인한다. 설치 후 장치를 검색하면 워커가 실행되며 이 예제는 `My eight-key simulator`를 반환한다.

실물 장치로 옮길 때는 워커의 `discover`에서 지원 장치만 반환하고, `open`에서 선택된 장치의 실제 펌웨어를 읽는다. `frame`은 완성된 JPEG 한 장을 전달받고, 입력 이벤트는 현재 세션과 장치 ID를 포함해야 한다. 배포 전에는 키 순서, 다이얼 방향, 화면 회전, USB 재연결, 워커 종료 후 재검색을 실제 장치로 확인한다. 공유할 때는 검증한 모델·펌웨어·기능과 시뮬레이션만 거친 항목을 구분해 적는다.

[워커 프로토콜과 패키지 규격](frame-adapter-guide.md) · [하드웨어 검증 절차](../compatibility/hardware-testing.md)
