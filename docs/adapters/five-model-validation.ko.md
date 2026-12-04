# 다섯 모델의 버튼 입력 전후 비교

클라우드 Windows의 Stream Deck **7.6.1.23033**에서 가상 기기 다섯 대를 함께 연결해 **58개 키**를 모두 눌렀다. 이 다섯 모델은 어댑터가 선언한 키 배열과 노브·터치 구성을 Stream Deck에 반영하는 과정을 확인하기 위해 골랐다. 다른 호환 기기도 그 기기에 맞는 프로필이나 워커로 배열과 입력·화면 매핑을 정의할 수 있다. [어댑터 작성 방법](https://github.com/restarea92/hellgato/blob/b079c9d4cad101bc4454995bbdb2abc9582b8bda/docs/adapters/author-guide.ko.md)

공식 지원 기기는 **N4 Pro** 한 종이다. **N4 CN**은 제보받은 실기에서 확인하기 위한 사용자 정의 어댑터이고, 나머지 세 모델은 배열과 노브 수를 달리한 가상 USB 예제다. [Windows 검사 23번](https://github.com/restarea92/hellgato/actions/runs/47388410883)

처음에는 각 키에 번호와 청록색 테두리만 보인다. 번호는 왼쪽 위에서 시작해 한 줄씩 오른쪽으로 증가한다. 한 번 누르면 배경이 청록색으로 채워진다. 각 표의 첫 줄은 **Stream Deck 편집기 창**, 둘째 줄은 **Hellgato가 가상 기기에 표시하도록 합성한 화면**이다. 실기 검증은 N4 CN의 USB 입력과 화면 위치, 노브·터치 동작을 확인하는 다음 단계다. 재연결도 별도로 확인한다.

## Stream Dog N4 Pro

공식 어댑터의 5열 × 2행 배열이다. 편집기에는 키 10개 아래에 터치바와 노브 4개가 표시된다.

| 화면 | 누르기 전 | 모든 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Stream Dog N4 Pro Stream Deck 편집기의 1~10번 테두리](images/five-models/coexist-n4-pro-initial-streamdeck.png) | ![Stream Dog N4 Pro Stream Deck 편집기의 1~10번 배경이 채워진 모습](images/five-models/coexist-n4-pro-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Stream Dog N4 Pro 기기 합성 화면의 1~10번 테두리](images/five-models/coexist-n4-pro-initial-composite.jpg) | ![Stream Dog N4 Pro 기기 합성 화면의 1~10번 배경이 채워진 모습](images/five-models/coexist-n4-pro-all-pressed-composite.jpg) |

## Mirabox N4 CN

N4 CN 어댑터를 추가하면 N4 Pro와 별도로 선택할 수 있다. 5열 × 2행 배열의 오른쪽 끝에는 위쪽 5번과 아래쪽 10번이 있다. USB ID `6602:1001`을 사용하는 이 프로필은 기본 N4 매핑을 따른다. [N4 CN 프로필](https://github.com/restarea92/hellgato/blob/b079c9d4cad101bc4454995bbdb2abc9582b8bda/docs/adapters/examples/mirabox-n4-cn-independent.hga) · [기기 제보 #107](https://github.com/restarea92/hellgato/issues/107)

| 화면 | 누르기 전 | 모든 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Mirabox N4 CN Stream Deck 편집기의 1~10번 테두리](images/five-models/coexist-n4-cn-initial-streamdeck.png) | ![Mirabox N4 CN Stream Deck 편집기의 1~10번 배경이 채워진 모습](images/five-models/coexist-n4-cn-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Mirabox N4 CN 기기 합성 화면의 1~10번 테두리](images/five-models/coexist-n4-cn-initial-composite.jpg) | ![Mirabox N4 CN 기기 합성 화면의 1~10번 배경이 채워진 모습](images/five-models/coexist-n4-cn-all-pressed-composite.jpg) |

## Sixteen Key Three Dial

8열 × 2행 배열에 터치바와 노브 3개를 둔 예제다. 윗줄 오른쪽 끝은 8번, 아랫줄 오른쪽 끝은 16번이다. [검사에 사용한 프로필](https://github.com/restarea92/hellgato/blob/b079c9d4cad101bc4454995bbdb2abc9582b8bda/test/windows/fixtures/sixteen-key-three-dial.hga)

| 화면 | 누르기 전 | 모든 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Sixteen Key Three Dial Stream Deck 편집기의 1~16번 테두리](images/five-models/coexist-three-dial-initial-streamdeck.png) | ![Sixteen Key Three Dial Stream Deck 편집기의 1~16번 배경이 채워진 모습](images/five-models/coexist-three-dial-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Sixteen Key Three Dial 기기 합성 화면의 1~16번 테두리](images/five-models/coexist-three-dial-initial-composite.jpg) | ![Sixteen Key Three Dial 기기 합성 화면의 1~16번 배경이 채워진 모습](images/five-models/coexist-three-dial-all-pressed-composite.jpg) |

## Square Sixteen Key

노브와 터치바가 없는 4열 × 4행 예제다. 8×2 예제와 키 수는 같지만, 네 줄에 4개씩 배치된다. [4×4 프로필](https://github.com/restarea92/hellgato/blob/b079c9d4cad101bc4454995bbdb2abc9582b8bda/docs/adapters/examples/square-sixteen-key.hga)

| 화면 | 누르기 전 | 모든 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Square Sixteen Key Stream Deck 편집기의 1~16번 테두리](images/five-models/coexist-square-initial-streamdeck.png) | ![Square Sixteen Key Stream Deck 편집기의 1~16번 배경이 채워진 모습](images/five-models/coexist-square-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Square Sixteen Key 기기 합성 화면의 1~16번 테두리](images/five-models/coexist-square-initial-composite.jpg) | ![Square Sixteen Key 기기 합성 화면의 1~16번 배경이 채워진 모습](images/five-models/coexist-square-all-pressed-composite.jpg) |

## Mini Six Key

버튼만 있는 3열 × 2행 예제다. 윗줄 1~3번과 아랫줄 4~6번이 모두 입력 후 채워졌다. [3×2 프로필](https://github.com/restarea92/hellgato/blob/b079c9d4cad101bc4454995bbdb2abc9582b8bda/docs/adapters/examples/mini-six-key.hga)

| 화면 | 누르기 전 | 모든 버튼을 누른 뒤 |
| --- | --- | --- |
| Stream Deck 편집기 | ![Mini Six Key Stream Deck 편집기의 1~6번 테두리](images/five-models/coexist-mini-initial-streamdeck.png) | ![Mini Six Key Stream Deck 편집기의 1~6번 배경이 채워진 모습](images/five-models/coexist-mini-all-pressed-streamdeck.png) |
| 기기 합성 화면 | ![Mini Six Key 기기 합성 화면의 1~6번 테두리](images/five-models/coexist-mini-initial-composite.jpg) | ![Mini Six Key 기기 합성 화면의 1~6번 배경이 채워진 모습](images/five-models/coexist-mini-all-pressed-composite.jpg) |

## 검사 방법과 원본 기록

다섯 모델을 먼저 등록하고 한 대씩 연결한 뒤, Stream Deck 편집기에서 다섯 모델을 차례로 선택하고 N4 Pro로 돌아오는 동작을 확인했다. 각 모델에 번호가 있는 키 액션을 할당한 다음 가상 키를 순서대로 눌렀다 놓았다. 초기 합성 화면에서는 모든 키의 테두리와 빈 배경을, 입력 후 새로 수신한 합성 화면에서는 모든 키의 채워진 배경을 검사했다. [검사 스크립트](https://github.com/restarea92/hellgato/blob/b2f2b3fe55294a8d39594f78ba12c6673b148e07/test/windows/installed-hga.ps1)

위 캡처 20장은 23번 실행이 저장한 원본 PNG와 JPEG다. 해당 실행의 `five-model-numbered-keys-47388410883` 아티팩트에서 모델별 입력 순서(`*-key-presses.json`), 키 좌표(`*-layout.json`)와 전체 결과(`result.json`)도 확인할 수 있다. [원본 아티팩트](https://github.com/restarea92/hellgato/actions/runs/47388410883/artifacts/15871030538)
