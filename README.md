# HWP2HWPX

HWP 파일을 HWPX나 PDF로 바꾸는 웹앱입니다. 변환은 브라우저 안에서 끝나며, 문서를 서버로 보내지 않습니다.

- 여러 파일이나 폴더를 한 번에 넣고 "변환 시작"을 누릅니다.
- HWPX, PDF, 둘 다 중에서 변환할 형식을 고릅니다.
- 파일별로 받거나, 폴더 구조를 유지한 ZIP 하나로 받습니다.
- 변환 전후 쪽수가 다르거나 내용 손실이 보고되면 "확인 필요"로 표시합니다. 이 검사는 한글 프로그램의 화면과 직접 비교하는 것이 아닙니다.
- PDF는 각 쪽을 200dpi 그림으로 담습니다. 글자를 선택하거나 검색할 수 없습니다. 변환하는 PC에 설치된 글꼴로 그리며, 문서의 글꼴이 없으면 "확인 필요"로 표시합니다.
- 암호 문서는 건너뜁니다. 이미 HWPX인 파일은 PDF로만 변환합니다.
- 배포용(읽기 전용) 문서도 변환합니다. 결과 파일에는 편집 제한이 남지 않습니다.
- PC의 Chrome, Edge, 웨일을 기준으로 만들었습니다.

## 배포

빌드 과정이 없습니다. GitHub의 Settings > Pages에서 `main` 브랜치의 `/ (root)`를 선택하면 됩니다.

## 개발

파일을 직접 열면 동작하지 않으므로 로컬 서버로 엽니다.

```bash
python3 -m http.server 8000
```

`index.html`, `style.css`, `app.js`, `lib.js`, `pdf.js`, `worker.js`를 고친 뒤에는 `npm run stamp`를 실행합니다. 브라우저에 저장된 옛 파일이 새 화면과 섞이지 않도록 파일 주소의 버전을 바꿉니다.

테스트는 Node.js 22 이상에서 실행합니다. 한글 파일 이름을 쓰므로 UTF-8 로캘이 필요합니다.

```bash
npm install
npx playwright install chromium
npm test
```

`SAMPLES=/폴더/경로 npm test`로 실행하면 그 폴더의 HWP 파일도 HWPX와 PDF로 변환해 봅니다. 실제 문서는 저장소에 올리지 마세요. `.gitignore`가 HWP와 HWPX 파일을 제외합니다.

## 사용한 오픈소스

| 이름 | 버전 | 라이선스 |
|---|---|---|
| [rhwp](https://github.com/edwardkim/rhwp) (`@rhwp/core`) | 0.9.3 | MIT |
| [fflate](https://github.com/101arrowz/fflate) | 0.8.4 | MIT |
| [Pretendard](https://github.com/orioncactus/pretendard) | 1.3.9 | OFL-1.1 |

라이선스 전문은 `vendor/` 아래에 있습니다. `vendor/rhwp/rhwp_bg.wasm.gz`는 패키지의 `rhwp_bg.wasm`을 gzip으로 압축한 파일입니다.
