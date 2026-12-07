# 첫 Hellgato 어댑터 만들기

프로필을 지원하는 USB/IP용 Windows x64 빌드를 사용한다. 직접 개발한 워커를 패키징할 때는 Node.js 24가 필요하다.

## N4 CN 예제로 가상 기기 등록하기

이 예제에서는 Stream Deck 편집기에 가상 기기를 등록한다. 내장 미라박스 워커는 프레임마다 전체 화면 JPEG 한 장을 보내며, N4 CN 실기기는 이 전송을 지원하지 않아 테스트에서 검은 화면이 표시됐다. 실기 화면 출력을 사용할 기기는 USB ID로 확인한다. [MiraBox 지원 기기 목록](https://github.com/restarea92/hellgato#compatibility) · [N4 CN 실기기 테스트](https://github.com/restarea92/hellgato/issues/107#issuecomment-7473016343)

[독립 N4 CN 예제](examples/mirabox-n4-cn-independent.hga)를 UTF-8 텍스트 편집기로 연다. 고유한 `id`와 Stream Deck에 표시할 `name`을 지정한다. `vendorId`와 `productId`에는 실기기의 USB VID/PID를 10진수로 넣는다. 예제의 `26114:4097`은 `6602:1001`에 해당한다. 파일을 `.hga`로 저장하고 **어댑터 관리 → .hga 추가**에서 가져온다.

`driver`가 `mirabox`이고 `layout`을 생략하면 내장 워커가 기본 N4 키·노브·터치 매핑을 사용한다. 예제는 N4 CN을 내장 N4 Pro와 별도 모델로 등록하고 가상 USB 제품 ID를 자동 할당한다. 어댑터를 업데이트할 때는 `id`를 유지하고 `version`을 올린다. 내장 10키 모델을 공유하려면 `"hostTargetRef": "hellgato/mirabox-ten-key"`를 지정한다. 장치별 연결 시리얼은 별도로 유지된다.

![Stream Deck 편집기의 공식 N4 Pro](images/stream-deck-n4-pro.png)

![Stream Deck 편집기의 독립 N4 CN](images/stream-deck-n4-cn.png)

Stream Deck 7.6.0에서 가상 N4 Pro와 N4 CN을 각각 선택했다. N4 CN의 오른쪽 위·아래 키에 지정한 폴더가 가상 입력으로 각각 열리고 이전 화면으로 돌아오는 것을 확인했다. [Windows 검증](https://github.com/restarea92/hellgato/actions/runs/47329314317)

N4 CN 실기기의 입력과 재연결은 별도 검증이 필요하다.

### SDK에서 확인할 항목

- 키 행·열, 키 이미지 해상도, 화면 크기와 키 배치를 확인한다. 전송할 키 이미지 크기와 합성 화면에 그릴 키 사각형 크기는 별도로 기록한다.
- 키 순서와 입력 코드를 확인한다. 노브와 터치가 있으면 입력 순서와 터치 영역 크기도 확인한다.

[미라박스 3×3 매핑 예제](examples/mirabox-grid.hga)의 `keyInputs`는 키별 입력 코드다. 화면은 레이아웃 크기의 JPEG 한 장으로 전송한다. `dialInputs`의 각 항목은 반시계 회전·시계 회전·클릭 코드 순서다. 키는 기본적으로 행 순서로 배치한다. 화면 크기나 실제 위치가 다르면 같은 `layout`에 `width`, `height`, `keys`, `dials`를 지정한다. 스트립이 있으면 논리 크기 `touchWidth`, `touchHeight`와 화면상의 `strip` 사각형을 지정한다. 예제의 USB ID와 매핑은 시험값이다. 기기의 통신 방식이 다르면 아래 워커 작성 절차를 따른다.

## 가상 배치 합성하기

`driver`가 `virtual-usb`인 프로필은 `geometry`에 키 행·열, 키 이미지 크기, 노브 수, 선택적 터치 크기를 선언한다. 합성 화면의 좌표를 지정하려면 `layout.width`와 `layout.height`에 화면 크기, `layout.keys`와 `layout.strip`에 `[x,y,width,height]`, `layout.dials`에 `[x,y]` 중심을 넣는다. 키와 노브의 배열 순서가 입력 번호다. 키 좌표를 생략하면 왼쪽 위부터 행 순서로 배치한다.

공개 베타 0.6.0-beta.0의 Stream Deck 모델 등록은 논리 키 이미지 120×120, 노브 4개, 터치 800×100 조합을 지원한다. [공식 10키 모델을 공유하는 가상 HGA](examples/ten-key.hga)는 이 구성을 사용한다. [3×3 가상 HGA](examples/nine-key.hga)는 레이아웃 선언 형식의 예제다.

[16키·3노브 검증용 HGA](examples/sixteen-key-three-dial.hga)는 8열·2행(키 120×120), 노브 3개, 960×340 전체 화면, 그리고 두 키 행 아래를 가로지르는 960×100 터치바를 선언한다. 헬가토에서 **어댑터 추가 → 추가하고 연결**을 선택하면 공식 앱용 가상 모델을 준비한다. 실행 중인 공식 앱은 바뀐 모델을 반영하기 위해 다시 시작한다. 이 예제는 공개 베타가 아닌 별도 Windows 실설치 검증 대상이다. 물리 장치 없이 새 모델이 표시되고 마지막 키에 배정한 동작이 실행되는지를 검사한다.

![N4 Pro, N4 CN, Mini, XL의 Hellgato 합성 화면](images/four-composited-layouts.png)

Mini 2×3과 XL 4×8은 제조사 규격으로 만든 Hellgato 합성 예시다. 키 간격과 여백은 테스트용이며, 물리 스위치는 생략했다. 편집기 등록과 실기기 동작은 확인하지 않았다. [Mini SDK](https://github.com/MiraboxSpace/StreamDock-Device-SDK/blob/87ff56674cb3772dc2a13376d174c33c37964607/CPP-SDK/src/HotspotDevice/StreamDockMini/streamdockMini.cpp#L45) · [XL SDK](https://github.com/MiraboxSpace/StreamDock-Device-SDK/blob/87ff56674cb3772dc2a13376d174c33c37964607/CPP-SDK/src/HotspotDevice/StreamDockXL/streamdockXL.cpp#L47)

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

어댑터 관리에서 HGA 추가를 선택하고 이름, 버전과 외부 코드 안내를 확인한다. 설치 후 장치를 검색하면 워커가 실행되며 이 예제는 `My eight-key simulator`를 반환한다.

실물 장치로 옮길 때는 워커의 `discover`에서 지원 장치만 반환하고, `open`에서 선택된 장치의 실제 펌웨어를 읽는다. `frame`은 완성된 JPEG 한 장을 전달받고, 입력 이벤트는 현재 세션과 장치 ID를 포함해야 한다. 배포 전에는 키 순서, 다이얼 방향, 화면 회전, USB 재연결, 워커 종료 후 재검색을 실제 장치로 확인한다. 공유할 때는 검증한 모델·펌웨어·기능과 시뮬레이션만 거친 항목을 구분해 적는다.

[워커 프로토콜과 패키지 규격](frame-adapter-guide.md) · [하드웨어 검증 절차](../compatibility/hardware-testing.md)

### 다섯 모델 동시 검증 예제

공식 N4 Pro 어댑터와 다음 네 사용자 어댑터를 같은 설치 환경에 추가한다.

| 모델 | 예제 | 키 배열 | 노브 |
| --- | --- | --- | --- |
| 일반 N4 (N4 CN) | `examples/mirabox-n4-cn-independent.hga` | 5×2 | 4 |
| 8×2 커스텀 | `examples/sixteen-key-three-dial.hga` | 8×2 | 3 |
| 버튼 전용 4×4 | `examples/square-sixteen-key.hga` | 4×4 | 0 |
| 버튼 전용 3×2 | `examples/mini-six-key.hga` | 3×2 | 0 |

Windows 설치 검사는 각 모델의 모든 키에 액션을 저장한 다음, 다섯 모델이 서로 다른 모델 ID로 함께 연결된 상태에서 각 모델의 모든 번호 키를 한 번씩 눌러 모든 네모의 배경이 채워졌는지 확인한다. 초기 상태와 전체 입력 후 상태마다 Stream Deck 앱 창과 실제 합성 화면을 함께 저장한다. 이 검사는 가상 장치 입력을 사용하며 실제 USB 하드웨어 검증을 대신하지 않는다.

각 키에는 행 우선 1번부터 번호가 표시된다. 다섯 모델의 58개 키를 모두 한 번씩 누른 뒤, 각 키의 네모 안쪽 색을 검사한다. CI의 `five-model-numbered-keys-<실행 ID>` 아티팩트에는 모델별 초기·전체 입력 후 앱 화면/합성 화면 4장과 입력 인덱스 기록을 저장한다.
