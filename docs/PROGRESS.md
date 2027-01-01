# 진행 상황 (클린 재구현)

2026-12-30. main 은 처음부터 다시 쓴 MIT 구현이다(단, 2026.12.30-3 까지는 아바타와 src/config.ts 에 SUL 원본에서 온 것이 있었다. 아래 2026.12.30-4 참고). 이전 SUL 포크는 로컬
`sul-fork` 브랜치에만 있고 배포 대상이 아니다. 명세는 docs/SPEC.md, 그 전 과정은 이 문서에만 있다.

## 완료

- 명세(docs/SPEC.md)와 기반(config/types/fakes)을 직접 작성, 모듈 10개는 명세 기반으로 병렬 구현
  (herdr 어댑터, registry/journal/worklog, signals, sessions, messenger 4종, launch/adopt,
  flow(claim/object/close/watch)/pause, monitors/heavy, CLI+sync/boot, 스킬 문서).
- 구현 규칙: 업스트림 소스(.upstream, ~/.rezong/src, sul-fork) 열람 금지, 셸 문자열 금지(argv만),
  시험은 전부 가짜 runner/clock/fetch 로 network·실프로세스 없음.
- 검증: `bun test` 154/154, `bun run typecheck` 깨끗함. `catalog` 23개 명령이 SKILL.md 표와 일치.
  `launch --dry-run` 으로 조립된 브리프·footer·argv 확인.

## dori 대비 범위 (의도된 차이)

- 지원 런타임: herdr 전용(누마루가 herdr에 상태를 직접 보고). hc·omo-host 없음.
- 포함: launch/adopt/reopen/tell/claim(부분 완료 포함)/object/close/watch/pause/resume, report/inbox/checkpoint/worklog,
  review-receipt/merge-gate,
  freshness/dead-panes/guard/can-launch/heavy, sync/boot, send(slack/telegram/discord, 파일은 slack),
  reply, thread-done, react, thread(telegram/discord), inbound(telegram/slack/discord), transcribe 훅.
- 닫힌 레인에서 배우기(distill, runbook): 2026-12-31 초안. 승인 때의 도구 판이 지금과 벌어졌는지는 보지 않는다(R32-27). 레종은
  날짜식 판을 써서 "몇 판 벌어짐"을 셀 수 없으므로, 만료일(기본 60일, 최대 180일)이 그 일을 대신한다. 도구가 크게 바뀌어
  그 전에 틀리게 된 runbook 은 고쳐서 다시 승인하거나 파일을 치우면 레인에 더 알려지지 않는다.
- lane-review(R32-19)는 아직 없다. distill 은 그 기록(`<key>.reviews.jsonl`)이 있어야 `procedure` 를 내므로, 만들기 전에는
  모든 레인이 `pitfalls` 까지만 가고 `runbook approve` 는 거부된다.
- 미포함(로드맵): lane-review, memory 노트, verify-pr, slack·discord presence(온라인 표시 유지), supervision 예산,
  리드 하니스(up/duty/backlog), 텔레메트리(아예 없음 - 아무것도 보내지 않음).
- 전달 경로 단순화: 텍스트 전달은 `herdr agent prompt --wait` 한 가지(화면 diff 재전송 없음).

## 검증(설치·연동) 기록 (2026-12-30)

- `npm pack` -> rezong-2026.12.30-2.tgz; 샌드박스 홈에서 `bun add -g file:...` 로 설치하면
  `rezong`/`dori` bin 이 생기고 catalog·can-launch 동작.
- 누마루 층: `nmr layers --layer <repo> --trust-layer` -> `ready rezong 2026.12.30-2 level 2`;
  격리 세션에서 rezong-mode 스킬 인식 확인.
- 실전 레인 왕복(herdr w6 + nmr --yolo, 상태는 /tmp 격리): launch -> STARTUP_OK(누마루 goal 엔트리로
  확인) -> 레인이 파일 작성·checkpoint·claim-done -> sync 가 세션 id 식별 -> close 가 file·cmd 두 신호를
  생중계 검증하고 탭 정리.
- 실측으로 고친 herdr 어댑터 사실: tab id 는 root_pane/tab 안에 있음; pane run·send-keys 는 성공 시
  출력이 없음; pane read 는 평문(+--lines); pane run 은 인자를 공백으로 이어 셸에 타이핑하므로
  셸 인용을 직접 한다(shellQuote).

## 남은 일

- 2027.1.1-2: push 를 일부러 막아 둔 저장소(모든 원격의 push URL 이 주소 모양이 아니고 그 이름의 저장소도 없을 때)에서는 "원격에 없는 커밋" 검사를 건너뛴다(사용자 2027-01-01 "다음 판에서 레종 일 처리"). 추적 파일의 미커밋 변경은 그대로 막고, push 할 수 있는 원격이 하나라도 있으면 지금처럼 검사한다. `git remote` 자체가 실패하면 이제 미푸시로 본다(SPEC 에 따라 전에는 통과했던 것). 실제 증상 저장소(~/project/numaru, 로컬 커밋 444개)에서 기준판은 문제를 내고 새 판은 내지 않는 것을 확인. dori 증분은 없음(main 이 기준 c529361c 그대로). 601/601 통과, typecheck 깨끗. 막힌 저장소에서도 레인 이름의 worktree 는 닫은 뒤 지워진다 — 브랜치 없이(detached) 만든 커밋은 찾기 어려워진다.
- 2027.1.1-1: **기준을 dori 로 바꾼 첫 판**(사용자 2026-12-31 "rezong은 dori를 기준"). github.com/sisyphuslabs/omo-dori-mode-experimental c529361c 와 전수 대조(64묶음, STATUS-macpro1.md) 하여 결함 14건과 체감 큰 부분 5건을 고쳤다. 병합 관문(인용·코드 울타리 안의 판정을 세지 않음, 옛 CLEAR 지우기, 끝나지 않은 pull_request 워크플로 거부, 저장소가 허락하는 병합 방식 고르기), 사라지던 기록(원격 작업 영수증 비교, 끊긴 줄 뒤 새 줄, 읽을 수 없는 레인 파일 알리기), 자주 보고하는 레인도 20분마다 게시, 띄우기 실패 정리와 없는 --cwd 거부와 시작 실패 문구 표, 공백 글 거부·실시간 위치·General 주제, 리드가 듣는 STUCK·SILENT 와 사진·파일 받기(fetch)와 감시 하나만 돌기. dori 는 2026-11-08 부터 Sustainable Use License 이므로 코드를 옮기지 않고 동작만 보고 새로 썼다. 596/596 통과, typecheck 깨끗. 바뀐 것: freshness 무늬 ^[LNPST], nudgeAfterMin 기본값 10. 실제 GitHub PR·메신저·레인 왕복은 미확인.
- dori 와 kbsi rezong-mode 의 관계: 같은 내용이 아니다. kbsi 판은 dori 0057f49(2026-10-15)에서 갈라졌고 공통 부분은 dori 가 153커밋 앞선다. kbsi 에만 있던 것은 lane-review 만 빼고 레종이 이미 가졌다.
- 2026.12.31-2: 더 새로운 원본(kbsi 0.2.20 가지의 rezong-mode) 전수 대조 55묶음(STATUS-rezong2.md) 가운데 40여 건 반영. 결함 7(전달 판정, 입력 줄 보호, 증거 여러 개, 닫힌 레인 claim, 모르는 key, 주제 번호, {key} 훅), 부분 완료(partial-claimed·자동 이어 가기·정지 조건·report.json), 검토 기록·병합 관문(review-receipt/merge-gate, 자기 검토 거부 — 저장소 못 읽는 열린 레인 거부, BLOCK 은 기록), distill·runbook(lane-review 없는 동안 승인은 거부됨 — 다음 증분), 스레드 주소 한 꼴과 reply/thread-done, Discord·Slack 받기, 리드 inbox, macOS 메모리 압박 지표. 남긴 것: lane-review(R32-19), Slack 사용자 토큰 기능(R32-33, 하지 않음으로 기록), presence(R32-36·37), 발췌 거르기 보강(검토 D2)·threadDone 거르기(D5)·HERDR_PANE_ID 없는 기록 표시(D6)·lock GC 시험(D3)·tell --done 한도(D4). 실제 메신저·레인 왕복은 미확인.


- 2026.12.31-1: 원본 rezong-mode 전수 대조(81묶음, .numaru 쪽 STATUS-rezong.md)에 따라 56개 차이를 넣었다. 결함 21개(레지스트리 경합, 신호 문법, adopt/close 의 남의 창, pause 거짓 성공, 감시 죽음, Discord 스레드, 재시도, inbound 여러 줄 등) 수정, 신호 cmd 의 폴더·2분 제한·url/sha256/JSON 신호, 안 올린 커밋이 있으면 자동 닫기 거부와 작업 폴더 제거, 보고가 리드 창에 닿는 relay, 활동/게시 시계 분리, 메신저 재시도·Slack 파일·스레드 관리 명령·react·typing, reopen/tell/sync --write, 새 문서(onboarding/writing)와 상시 규칙. 네 컴퓨터 초안(32커밋) + 통합 + 독립 검토(macpro1) 후 B1(탭째 닫기)을 고침. bun test 340/340, typecheck(TS 7.1.2) 깨끗. 실제 메신저·실제 레인 왕복은 이번에도 미확인. R31-70(Telegram 초안 흘리기)은 생략(사용처 없음), Discord presence 는 로드맵.


- 2026-12-30: `npm publish --tag latest` 로 rezong@2026.12.30-2 배포 완료(웹 OTP 인증).
  공개 레지스트리에서 `bun add -g rezong` 설치와 rezong/dori bin 동작 확인.
  주의: bin 경로에 `./` 접두사가 있으면 npm 이 bin 을 제거한다(접두사 없이 적을 것).
- slack/discord 실연동과 inbound 실연동(세 플랫폼)은 토큰 없이 단위시험만.
- 로드맵(위 '미포함' 항목)과 hc 지원은 후속.
- Discord 온라인 표시(R31-76)는 일부러 미뤘다. 지금은 REST 로 보내기만 하므로 봇이 오프라인으로 보인다. 켜 두려면
  Gateway(WebSocket) 연결과 heartbeat 를 계속 유지해야 한다. Discord 받기(R32-31)는 REST 로 만들어 함께 쓸 연결이
  없으므로, 온라인 표시만을 위해 연결을 유지할지는 따로 정한다.
- Slack 사용자 토큰의 Threads 보기와 안 읽은 DM(R32-33)은 하지 않기로 했다. 공개되지 않은 API 라 예고 없이 바뀔 수 있고,
  브라우저 쿠키(그 사람의 로그인 전체)가 있어야 하는데 setup.md 는 그것을 권하지 않는다. 봇 토큰으로 채널과 레종이 쓴
  스레드를 읽는 것(R32-32)으로 대신하고, 주인 자신의 토큰이면 받기를 거부한다. DM 은 그 대화의 id(`D...`)를
  `inbound.slack.channels` 에 적으면 읽는다.
- Discord 받기는 설정에 적은 채널과 스레드만 읽는다. `thread discord create` 로 연 스레드의 답글은 그 스레드를 설정에
  적기 전에는 오지 않는다. Slack 처럼 쓴 스레드를 따라가게 할지는 정할 일이다.
- 스레드 주소·reply·thread-done·Slack/Discord 받기(R32-28~34, 38, 39)는 가짜 fetch 와 이 컴퓨터의 대역 서버로만 시험했다.
- 2026.12.30-3: herdr 가 누마루 창에 `agent prompt` 를 거부(`agent_not_ready`)해 object-done·pause·resume·watch·freshness 의
  글이 레인에 닿지 않던 결함을 고침. 실제 herdr 에서 object-done 전달과 일하는 레인의 pause 를 확인. 목표가 없는 레인은
  resume 뒤 스스로 이어 가지 않으므로 리드가 말을 걸어야 한다.
- 2026.12.30-4: 도리(SUL)에서 온 것 두 가지를 뺐다. (1) 아바타: `dori-avatar.png` 와 같은 파일이던 것을 레종 고유 그림
  (헤드셋을 한 검은 고양이, 이미지 모델로 새로 생성)으로 교체. (2) `src/config.ts`: 도리의 config.ts 와 같은 줄이 많아
  표 하나에서 타입·기본값·읽기를 끌어내는 구조로 다시 썼다(설정 키와 동작은 그대로, 옛 것과 339가지 입력 결과 일치).
  레인 footer·README·SKILL.md 의 비슷한 문장과 세션 읽기 함수도 다시 썼다. 다음 검토에서 볼 작은 겹침(이름, 시험 틀,
  출력 문구)은 남아 있다.
  그 전 git 이력은 2026-12-30 에 걷어 내고 이 판의 내용으로 이력을 새로 시작했다. 옛 것이 든 npm 2026.12.30-2·-3 은 지우기로 했다.
