# 첫 Hellgato 어댑터 만들기

현재 Windows x64 설치본을 사용한다. 데이터 전용 HGA는 내장 드라이버와 장치 구성을 지정한다. 직접 개발한 워커를 패키징할 때는 Node.js 24가 필요하다. [HGA 형식과 공식 모델 공유](frame-adapter-guide.md#data-only-device-profiles)

## N4 CN 예제로 가상 기기 등록하기

이 예제는 일반 N4 CN의 가상 모델을 등록한다. 실기 전체 화면 JPEG 테스트에서는 검은 화면이 표시됐다. [실물 기기별 확인 범위](../guide.md#compatibility-and-limitations)

1. [독립 N4 CN 예제](examples/mirabox-n4-cn-independent.hga)를 그대로 저장한다. `driver`는 `mirabox`이며, 실기기의 USB VID/PID `6602:1001`을 10진수 `26114:4097`로 선언한다.
2. Stream Dog에서 **설정 → 가상 기기 → 가상 기기 사용**을 켠다. **어댑터 관리 → .hga 추가…**에서 파일을 열고 **기기 프로필 추가** 창에서 **추가하고 연결**을 누른다.
3. Stream Deck 편집기의 기기 목록에서 **Mirabox N4 CN**을 선택한다. 키 5개씩 두 줄, 노브 4개, 터치 스트립이 표시된다. 내장 모델 **Stream Dog N4 Pro**는 별도 항목으로 남는다.

`layout`을 생략하면 내장 워커의 기본 N4 배치를 사용한다. 이 예제는 가상 USB 제품 ID를 자동 할당한다. 새 모델을 만들 때는 고유한 `id`와 표시할 `name`을 지정하고, 기존 모델의 프로필을 갱신할 때는 `id`를 유지하고 `version`을 올린다.

![Stream Deck 편집기의 공식 N4 Pro](images/stream-deck-n4-pro.png)

![Stream Deck 편집기의 독립 N4 CN](images/stream-deck-n4-cn.png)

[Windows 편집기 검증과 실기 확인 범위](https://github.com/restarea92/hellgato/blob/main/docs/adapters/layout-examples.md#what-the-test-covered)

### SDK에서 확인할 항목

- 키 행·열, 키 이미지 해상도, 화면 크기와 키 배치를 확인한다. 전송할 키 이미지 크기와 합성 화면에 그릴 키 사각형 크기는 별도로 기록한다.
- 키 순서와 입력 코드를 확인한다. 노브와 터치가 있으면 입력 순서와 터치 영역 크기도 확인한다.

[미라박스 3×3 매핑 예제](examples/mirabox-grid.hga)의 `keyInputs`는 키별 입력 코드다. 화면은 레이아웃 크기의 JPEG 한 장으로 전송한다. `dialInputs`의 각 항목은 반시계 회전·시계 회전·클릭 코드 순서다. 키는 기본적으로 행 순서로 배치한다. 화면 크기나 실제 위치가 다르면 같은 `layout`에 `width`, `height`, `keys`, `dials`를 지정한다. 스트립이 있으면 논리 크기 `touchWidth`, `touchHeight`와 화면상의 `strip` 사각형을 지정한다. 예제의 USB ID와 매핑은 시험값이다. 기기의 통신 방식이 다르면 아래 워커 작성 절차를 따른다.

## 가상 배치 합성하기

`driver`가 `virtual-usb`인 프로필은 `geometry`에 키 행·열, 키 이미지 크기, 노브 수, 선택적 터치 크기를 선언한다. 합성 화면의 좌표를 지정하려면 `layout.width`와 `layout.height`에 화면 크기, `layout.keys`와 `layout.strip`에 `[x,y,width,height]`, `layout.dials`에 `[x,y]` 중심을 넣는다. 키와 노브의 배열 순서가 입력 번호다. 키 좌표를 생략하면 왼쪽 위부터 행 순서로 배치한다.

[공식 10키 모델을 공유하는 가상 HGA](examples/ten-key.hga)는 논리 키 이미지 120×120, 노브 4개, 터치 스트립 800×100 구성을 사용한다. [3×3 가상 HGA](examples/nine-key.hga)는 레이아웃 선언 형식의 예제다.

[16키·3노브 예제](examples/sixteen-key-three-dial.hga)를 같은 방법으로 가져오고 Stream Deck에서 **Sixteen Key Three Dial**을 선택한다. 편집기에는 8열·2행과 노브 3개가 표시된다. 이 프로필은 960×340 합성 화면과 두 키 행 아래의 960×100 터치 스트립을 선언한다. 모델 구성이 바뀌면 Stream Dog가 Stream Deck를 다시 시작할 수 있다. [편집기 캡처](https://github.com/restarea92/hellgato/blob/main/docs/adapters/layout-examples.md)

![N4 Pro, N4 CN, Mini, XL의 Hellgato 합성 화면](images/four-composited-layouts.png)

위 그림의 Mini와 XL은 합성 화면 예시다. 실물 Mini·XL에 대한 검증 기록은 없다. 별도의 버튼 전용 **Mini Six Key** 가상 모델은 Windows 편집기에서 확인했다.

데이터 전용 프로필은 `.hga` 텍스트 파일로 공유할 수 있다. ZIP 형식이 필요하면 같은 JSON을 `work/my-profile/adapter.json`으로 저장한 뒤 패키징하고 검사 결과가 `data-only`인지 확인한다.

```powershell
node scripts/stream-dog/pack-adapter.mjs work/my-profile work/MyProfile.hga
```

## 실행형 어댑터 만들기

### 1. 워커 준비

PowerShell에서 다음 명령을 실행한다.

```powershell
New-Item -ItemType Directory -Force work/my-adapter | Out-Null
Copy-Item adapters/simulator/worker.mjs work/my-adapter/worker.mjs
```

복사한 워커에서 `device.adapterId` 값을 `my-eight-key`로 바꾼다. 내장 시뮬레이터와 구별하기 위해 `device.displayName`도 `My eight-key simulator`로 바꾼다. 워커가 시작할 때 보내는 `ready.adapterId`와 장치 검색 결과의 `adapterId`가 다음 단계의 패키지 ID와 일치해야 한다.

### 2. 메타데이터 작성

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

기존 워커를 독립 모델로 등록하려면 `hostTarget.protocol`을 `virtual-usb`로 지정하고, 해당 모델의 논리 키 크기·키 배열·노브·터치 사양과 사용 중이지 않은 가상 `hostTarget.config.productId`를 설정한다. `hostTargetRef`와 `hostTarget.lineup`은 생략한다.

버튼 전용 베이스를 지원하는 빌드에서는 `encoderCount`, `touchWidth`, `touchHeight`가 모두 `0`이면 Stream Deck XL 기반의 독립 모델을 준비한다. 노브 또는 터치바가 있으면 기존 Plus 기반 경로를 사용한다. 순정 모델의 배열은 수정하지 않고 새 모델의 복사본에 어댑터 배열을 적용한다.

### 3. 패키징하고 실행 전에 검사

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

### 4. 설치하고 실물 장치로 확장

**어댑터 관리 → .hga 추가…**에서 이름, 버전과 외부 코드 안내를 확인한다. 설치한 어댑터에서 **기기 검색**을 누르면 워커가 실행되며 이 예제는 `My eight-key simulator`를 반환한다.

실물 장치로 옮길 때는 워커의 `discover`에서 지원 장치만 반환하고, `open`에서 선택된 장치의 실제 펌웨어를 읽는다. `frame`은 완성된 JPEG 한 장을 전달받고, 입력 이벤트는 현재 세션과 장치 ID를 포함해야 한다. 배포 전에는 키 순서, 다이얼 방향, 화면 회전, USB 재연결, 워커 종료 후 재검색을 실제 장치로 확인한다. 공유할 때는 검증한 모델·펌웨어·기능과 시뮬레이션만 거친 항목을 구분해 적는다.

[워커 프로토콜과 패키지 규격](frame-adapter-guide.md) · [하드웨어 검증 절차](../compatibility/hardware-testing.md)
