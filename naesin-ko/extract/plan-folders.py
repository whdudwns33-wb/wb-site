# 족보닷컴 국어 PDF 목록 → 단원 폴더(팩 id) 배치 계획. 복사는 하지 않고 계획(tsv)만 낸다.
#   python3 naesin-ko/extract/plan-folders.py <파일목록.txt> <계획.tsv>
#   파일목록: 원본 뿌리(족보닷컴 자료/국어)의 ./중1, ./중2, ./중3, ./고1, ./고2·3 아래 PDF 상대경로
#   계획 한 줄: "<원본 상대경로>\t<교과서·학기 서랍>/<팩 id 폴더>"  (docs/자료-폴더-표준.md §1·§2)
# 인자 없이 돌리면 자체 점검만 한다.
import re
import sys
from unicodedata import normalize

PUB = {'미래엔(민병곤)': 'mirae-minbyeonggon', '미래엔(신유식)': 'mirae-shinyoungsik', '비상(김진수)': 'bisang-kimjinsu',
       '비상(박영민)': 'bisang-parkyeongmin', '비상(박현숙)': 'bisang-parkhyeonsuk', '지학사(이삼형)': 'jihak-lisamhyeong',
       '창비(이도영)': 'changbi-leedoyeong', '천재(노미숙)': 'cheonjae-nomisuk', '천재(박영목)': 'cheonjae-parkyeongmok',
       '천재(정호웅)': 'cheonjae-jeonghoung', '해냄(강양희)': 'haenaem-kangyanghui'}
ALIAS = {'해냄(걍양희)': '해냄(강양희)', '해냄(강영희)': '해냄(강양희)'}   # 파일 이름 오타
REV = {'1': '2022', '2': '2022', '3': '2015'}   # 2026년 시행 기준
HIGH_PUB = {**PUB, '미래엔(방민호)': 'mirae-bangminho', '비상(강호영)': 'bisang-kanghoyeong',
            '비상(이관규)': 'bisang-leegwangyu', '비상(최인영)': 'bisang-choiinyeong',
            '지학사(서혁)': 'jihak-seohyeok', '창비(최원식)': 'changbi-choiwonsik',
            '창비(최형용)': 'changbi-choihyeongyong', '천재(김수학)': 'cheonjae-kimsuhak',
            '천재(천경록)': 'cheonjae-cheongyeongnok', '해냄(송승훈)': 'haenaem-songseunghun'}
# 구 개정 선택과목도 별도 코드로 남겨 같은 교과서·대단원 번호와 섞이지 않게 한다.
HIGH_SUBJECT = {'공통국어1': 'common-ko-1', '공통국어2': 'common-ko-2', '문학': 'literature',
                '독서와 작문': 'reading-writing', '화법과 언어': 'speech-language',
                '독서': 'reading', '화법과 작문': 'speech-writing', '언어와 매체': 'language-media'}


def place_high(parts):
    if len(parts) != 5:
        return None
    grade, folder, _, subject, name = parts
    publisher = folder.replace(' ', '(', 1) + ')'
    if publisher not in HIGH_PUB or subject not in HIGH_SUBJECT:
        return None
    if (grade == '고1') != subject.startswith('공통국어'):
        return None
    unit = re.match(r'^\[[^]]+\]\s*(\d+)[-.]', name)
    imprint = re.search(r'_([^_()]+\([^()]+\))[ _]+(.+)\.pdf$', name)
    if not unit or not imprint or imprint[2] != ('고1 공통국어' if grade == '고1' else subject):
        return None
    # 문학 풀이완성의 저자 오기는 지면 머리말과 같은 좌표의 이해·실력완성 자료로 확인했다.
    known_typo = (publisher == '미래엔(방민호)' and subject == '문학' and
                  imprint[1] == '미래엔(신유식)' and name.startswith('[풀이완성] '))
    if imprint[1] != publisher and not known_typo:
        return None
    year = '2015' if subject in ('독서', '화법과 작문', '언어와 매체') else '2022'
    if grade == '고1':
        shelf = f'{grade} {publisher} {subject[-1]}학기'
        level = 'h1'
    else:
        shelf = f'{grade} {publisher} {subject} 학기 미지정'
        level = 'h23'
    pack = f'{year}-{HIGH_PUB[publisher]}-{level}-{HIGH_SUBJECT[subject]}-U{int(unit.group(1))}'
    return f'{shelf}/{pack}'


def place(p):
    """'./중2/천재 노미숙/…/[단원집중] 1-1.…_천재(노미숙) (1회).pdf' → '중2 천재(노미숙) 1학기/2022-cheonjae-nomisuk-m2-1-U1' (못 정하면 None)"""
    parts = normalize('NFC', p.removeprefix('./')).split('/')
    if parts[0] in ('고1', '고2·3'):
        return place_high(parts)
    name = parts[-1]
    g = parts[0][1]
    pub = re.search(r'(미래엔|비상|지학사|창비|천재|해냄)\((\S+?)\)', name)
    pubk = f'{pub.group(1)}({pub.group(2)})' if pub else parts[1].replace(' ', '(', 1) + ')'
    pubk = ALIAS.get(pubk, pubk)
    gm = re.search(r'\)\s?([123])-([12])|중([123]) 국어 ([123])-([12])|([12])학기', name)
    sem = (gm.group(2) or gm.group(5) or gm.group(6)) if gm else None
    if not sem:
        fm = re.search(r'/국어([12])/', p)
        sem = fm.group(1) if fm else None
    if name.startswith('[Final모의고사]'):
        unit = 'exam'
    else:
        um = re.search(r'\]\s*(?:개념이해[AB] )?(?:20\d\d )?(\d+)[-.]', name)
        unit = 'U' + um.group(1) if um else None
    if pubk not in PUB or not sem or not unit:
        return None
    base = f'{REV[g]}-{PUB[pubk]}-m{g}-{sem}'
    return f'중{g} {pubk} {sem}학기/' + (base + '-' + unit if unit != 'exam' else '시험 대비 모의고사')


def selftest():
    # 파일 이름에 학기가 없으면 상위 폴더 국어1/국어2 로 정한다
    assert place('./중2/천재 노미숙/단원집중/국어1/[단원집중] 1-1.가상 제목_중2 국어 천재(노미숙) (1회) [20문제] [Q].pdf') == '중2 천재(노미숙) 1학기/2022-cheonjae-nomisuk-m2-1-U1'
    assert place('./중2/모르는 출판사/[단원집중] 1-1.가상_중2 국어 모름(누구) (1회).pdf') is None
    assert place('./중2/천재 노미숙/서술형 공략/국어1/1/[서술형 공략] 1.가상 단원(01)_천재(노미숙)2-1 국어 [25문제].pdf') == '중2 천재(노미숙) 1학기/2022-cheonjae-nomisuk-m2-1-U1'
    assert place('./중3/천재 박영목/개념학습/국어2/[개념완성] 3-2.가상_천재(박영목) 중3 국어_step1.이해전략.pdf') == '중3 천재(박영목) 2학기/2015-cheonjae-parkyeongmok-m3-2-U3'
    assert place('./중1/해냄 강양희/실전대비/최다오답 공략/국어2/[최다오답 공략] 3.가상(01)_해냄(걍양희)1-2 국어 [20문제] [Q].pdf') == '중1 해냄(강양희) 2학기/2022-haenaem-kangyanghui-m1-2-U3'
    assert place('./중3/창비 이도영/시험직전대비/국어2/[Final모의고사] 2026년 2학기 기말 대비 중3 국어_창비(이도영)_1회 [Q].pdf') == '중3 창비(이도영) 2학기/시험 대비 모의고사'
    assert place('./고1/비상 강호영/개념완성/공통국어2/[이해완성] 2-1.가상_비상(강호영) 고1 공통국어.pdf') == '고1 비상(강호영) 2학기/2022-bisang-kanghoyeong-h1-common-ko-2-U2'
    assert place(normalize('NFD', './고2·3/미래엔 방민호/개념완성/문학/[풀이완성] 3-2.(1)가상_미래엔(신유식) 문학.pdf')) == '고2·3 미래엔(방민호) 문학 학기 미지정/2022-mirae-bangminho-h23-literature-U3'
    assert place('./고2·3/미래엔 방민호/개념완성/독서와 작문/[실력완성] 3-2.가상_미래엔(방민호) 독서와 작문.pdf') == '고2·3 미래엔(방민호) 독서와 작문 학기 미지정/2022-mirae-bangminho-h23-reading-writing-U3'
    assert place('./고2·3/비상 이관규/개념완성/독서/[이해완성] 1-1.가상_비상(이관규) 독서.pdf') == '고2·3 비상(이관규) 독서 학기 미지정/2015-bisang-leegwangyu-h23-reading-U1'
    assert place('./고2·3/미래엔 방민호/개념완성/문학/[이해완성] 1-1.가상_미래엔(방민호) 독서.pdf') is None
    assert place('./고2·3/미래엔 방민호/개념완성/문학/[이해완성] 1-1.가상_미래엔(신유식) 문학.pdf') is None
    print('plan-folders 자체 점검 통과')


if __name__ == '__main__':
    if len(sys.argv) < 3:
        selftest(); sys.exit(0)
    rows, bad = [], []
    for p in open(sys.argv[1], encoding='utf-8').read().splitlines():
        if not re.match(r'\./(?:중[123]|고1|고2·3)/', normalize('NFC', p)):
            continue
        f = place(p)
        (rows if f else bad).append(f'{p}\t{f}' if f else p)
    open(sys.argv[2], 'w', encoding='utf-8').write('\n'.join(rows) + '\n')
    print('배치', len(rows), '/ 못 정함', len(bad))
    for b in bad[:20]:
        print('  ?', b)
