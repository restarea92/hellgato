# 어댑터 배열 예제

Hellgato의 커스텀 어댑터는 호환 기기의 키 배열, 노브 수, 터치 영역을 정의한다. 아래 다섯 예제에서 같은 번호 버튼이 **Stream Deck 편집기**와 **Hellgato가 기기로 보내는 합성 화면**에 각각 어떻게 배치되는지 비교할 수 있다.

각 표의 왼쪽은 버튼을 누르기 전, 오른쪽은 해당 기기의 모든 버튼을 한 번씩 누른 뒤다. 번호는 왼쪽 위부터 행 순서로 매겼다. 누른 버튼은 청록색 테두리 안쪽까지 채워진다.

## Stream Dog N4 Pro

기본 제공 어댑터는 가로 5칸, 세로 2줄에 키 10개를 배치한다. 편집기에서는 키 아래에 터치바와 노브 4개가 보인다.

| 화면 | 누르기 전 | 10개 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Stream Dog N4 Pro Stream Deck 편집기에서 테두리만 보이는 1~10번 버튼](images/five-models/coexist-n4-pro-initial-streamdeck.png) | ![Stream Dog N4 Pro Stream Deck 편집기에서 배경이 채워진 1~10번 버튼](images/five-models/coexist-n4-pro-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Stream Dog N4 Pro 기기 합성 화면에서 테두리만 보이는 1~10번 버튼](images/five-models/coexist-n4-pro-initial-composite.jpg) | ![Stream Dog N4 Pro 기기 합성 화면에서 배경이 채워진 1~10번 버튼](images/five-models/coexist-n4-pro-all-pressed-composite.jpg) |

## Mirabox N4 CN

N4 CN 프로필은 기본 N4 입력·화면 매핑을 쓰면서 편집기에 독립된 이름으로 등록된다. 같은 5열 × 2행 배열에서 오른쪽 끝은 윗줄 5번, 아랫줄 10번이다. [N4 CN 프로필](https://github.com/restarea92/hellgato/blob/v0.6.0-beta.1/docs/adapters/examples/mirabox-n4-cn-independent.hga)

| 화면 | 누르기 전 | 10개 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Mirabox N4 CN Stream Deck 편집기에서 테두리만 보이는 1~10번 버튼](images/five-models/coexist-n4-cn-initial-streamdeck.png) | ![Mirabox N4 CN Stream Deck 편집기에서 배경이 채워진 1~10번 버튼](images/five-models/coexist-n4-cn-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Mirabox N4 CN 기기 합성 화면에서 테두리만 보이는 1~10번 버튼](images/five-models/coexist-n4-cn-initial-composite.jpg) | ![Mirabox N4 CN 기기 합성 화면에서 배경이 채워진 1~10번 버튼](images/five-models/coexist-n4-cn-all-pressed-composite.jpg) |

## 8열 × 2행 · 노브 3개

키 16개 아래에 터치바와 노브 3개를 둔 배열이다. 편집기에서 첫 줄의 마지막 키는 8번, 다음 줄의 첫 키는 9번이다. [8×2 예제 프로필](https://github.com/restarea92/hellgato/blob/v0.6.0-beta.1/docs/adapters/examples/sixteen-key-three-dial.hga)

| 화면 | 누르기 전 | 16개 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![8열 × 2행 · 노브 3개 Stream Deck 편집기에서 테두리만 보이는 1~16번 버튼](images/five-models/coexist-three-dial-initial-streamdeck.png) | ![8열 × 2행 · 노브 3개 Stream Deck 편집기에서 배경이 채워진 1~16번 버튼](images/five-models/coexist-three-dial-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![8열 × 2행 · 노브 3개 기기 합성 화면에서 테두리만 보이는 1~16번 버튼](images/five-models/coexist-three-dial-initial-composite.jpg) | ![8열 × 2행 · 노브 3개 기기 합성 화면에서 배경이 채워진 1~16번 버튼](images/five-models/coexist-three-dial-all-pressed-composite.jpg) |

## 4열 × 4행 · 버튼 전용

같은 16개 키를 네 줄로 배치한 예제다. 프로필에서 노브 수와 터치 영역의 너비·높이를 모두 0으로 지정하면 편집기에 버튼만 표시된다. [4×4 예제 프로필](https://github.com/restarea92/hellgato/blob/v0.6.0-beta.1/docs/adapters/examples/square-sixteen-key.hga)

| 화면 | 누르기 전 | 16개 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![4열 × 4행 · 버튼 전용 Stream Deck 편집기에서 테두리만 보이는 1~16번 버튼](images/five-models/coexist-square-initial-streamdeck.png) | ![4열 × 4행 · 버튼 전용 Stream Deck 편집기에서 배경이 채워진 1~16번 버튼](images/five-models/coexist-square-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![4열 × 4행 · 버튼 전용 기기 합성 화면에서 테두리만 보이는 1~16번 버튼](images/five-models/coexist-square-initial-composite.jpg) | ![4열 × 4행 · 버튼 전용 기기 합성 화면에서 배경이 채워진 1~16번 버튼](images/five-models/coexist-square-all-pressed-composite.jpg) |

## 3열 × 2행 · 버튼 전용

버튼 전용 배열의 열과 행을 줄인 예제다. 편집기와 합성 화면 모두 윗줄은 1~3번, 아랫줄은 4~6번이다. [3×2 예제 프로필](https://github.com/restarea92/hellgato/blob/v0.6.0-beta.1/docs/adapters/examples/mini-six-key.hga)

| 화면 | 누르기 전 | 6개 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![3열 × 2행 · 버튼 전용 Stream Deck 편집기에서 테두리만 보이는 1~6번 버튼](images/five-models/coexist-mini-initial-streamdeck.png) | ![3열 × 2행 · 버튼 전용 Stream Deck 편집기에서 배경이 채워진 1~6번 버튼](images/five-models/coexist-mini-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![3열 × 2행 · 버튼 전용 기기 합성 화면에서 테두리만 보이는 1~6번 버튼](images/five-models/coexist-mini-initial-composite.jpg) | ![3열 × 2행 · 버튼 전용 기기 합성 화면에서 배경이 채워진 1~6번 버튼](images/five-models/coexist-mini-all-pressed-composite.jpg) |

## 검증 환경

클라우드 Windows의 Stream Deck 7.6.1.23033에서 가상 기기 다섯 대를 함께 연결하고 총 58개 버튼을 검증했다. N4 Pro는 공식 지원 기기다. N4 CN은 실제 기기의 USB 입력과 화면 매핑을 확인하기 위한 사용자 정의 프로필이고, 나머지 세 가지는 배열을 바꿔 만든 가상 USB 예제다. [Windows 검사 23번](https://github.com/restarea92/hellgato/actions/runs/47388410883) · [캡처 원본과 버튼 입력 기록 (ZIP)](https://raw.githubusercontent.com/restarea92/hellgato/842ec9510b4afe46f8c7e83983813b090d1a0433/test/windows/evidence/five-model-keys-run-23.zip)
