"""자체 창작 글꼴·좌표 자료로 PUA 대응표를 확인한다."""
from pathlib import Path
from runpy import run_path

restore = run_path(str(Path(__file__).with_name("pdf-spans.py")))["restore_private_char"]

# 같은 사설 코드의 기호 글리프와 실제 옛한글 인코딩을 따로 읽는다.
assert restore("\uE38A", {(0xFFFD, 0xE38A)}) == "◆"
assert restore("\uE38A", {(0xE38A, 123)}) == "\u1103\u119E"
assert restore("\uE823", {(0xFFFD, 0xE823)}) == "[1]"
assert restore("\uE85F", {(0xFFFD, 0xE85F)}) == "◇"
assert restore("\uEF1B", {(0xEF1B, 456)}) == "\u1145\u1165\u11AB"

# 다른 CID나 겹친 글리프, 대응표에 없는 코드를 추정하지 않는다.
assert restore("\uE823", {(0xFFFD, 123)}) == "\uE823"
assert restore("\uE823", {(0xFFFD, 0xE823), (0xFFFD, 123)}) == "\uE823"
assert restore("\uF000", {(0xF000, 123)}) == "\uF000"
assert restore("\U000F0000", ()) == "\U000F0000"
print("PUA 합성 테스트 9개 통과")
