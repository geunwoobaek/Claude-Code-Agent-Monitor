export const meta = {
  name: "claude-improvement-loop",
  description:
    "관제탑 실측·세션 전사·외부 기법을 교차해 Claude Code 운용 개선안을 발굴하고, 이득 주장을 반증한 뒤 적용 가능한 것만 남긴다",
  whenToUse:
    "Claude Code 사용 자체를 개선하고 싶을 때. 토큰/비용, 반복 실패 패턴, 하네스·스킬·워크플로우 설계, 신규 기능 활용. 무인 반복 실행 전제 — 상태 파일로 라운드를 이어가고 무변화가 이어지면 스스로 멈춘다.",
  phases: [
    { title: "Load", detail: "상태 복원 + 이미 채택/기각된 개선안 회수" },
    { title: "Probe", detail: "자기 계측 3축 + 외부 1축 병렬 조사" },
    { title: "Refute", detail: '"이득이 있다"는 주장을 실측으로 반증' },
    { title: "Converge", detail: "적용 가능하고 검증 방법이 있는 것만 채택" },
    { title: "Persist", detail: "상태 저장 + 개선안 대장 갱신" },
  ],
};

// ── 이 트랙이 다른 트랙과 다른 점 ─────────────────────────────────────────────
// 사업/수익화 트랙은 외부 세계를 조사한다. 이 트랙은 **자기 자신의 실측 데이터**가
// 이미 손 안에 있다. 관제탑(localhost:4820)이 615개 세션·15만 이벤트·비용을 들고 있고,
// ~/.claude/projects 에 전사가 그대로 있다. 그래서 Probe 4축 중 3축을 자기 데이터에 쓴다.
// 웹에서 "이렇게 하면 좋대요"를 줍는 것보다, 내 세션이 실제로 어디서 토큰을 태우고
// 어디서 반복 실패하는지를 세는 게 압도적으로 값이 크다.
//
// 안전: 이 루프는 **제안만** 한다. settings.json·CLAUDE.md·훅·스킬을 무인으로 고치지
// 않는다. 무인 자동 변경은 되돌리기 어렵고, 잘못되면 모든 세션이 동시에 망가진다.
// ─────────────────────────────────────────────────────────────────────────────

const A = (typeof args === "object" && args) || {};
const STATE_PATH =
  A.statePath || "/Users/umos_geunu.baek/workspace/.fleet/research/claude-improvement/state.json";
const DIGEST_DIR =
  A.digestDir || "/Users/umos_geunu.baek/workspace/.fleet/research/claude-improvement/digest";
const LEDGER =
  A.ledger || "/Users/umos_geunu.baek/workspace/.fleet/research/claude-improvement/proposals.md";
const MAX_REFUTE = A.maxRefute || 3; // 한 축이 한 번에 가져갈 수 있는 최대 반증 건수
const REFUTE_BUDGET = A.refuteBudget || 4; // **전역** 반증 예산. 총 에이전트 = Load1+Probe4+이것+Converge1+Persist1
let refuteLeft = REFUTE_BUDGET;
let axesLeft = 0; // 반증 배정을 아직 안 받은 축/질문 수. pipeline 직전에 채운다
const HALT_STREAK = A.haltStreak || 2;
const MIN_BUDGET = A.minBudget || 60_000;

const DASH = "http://localhost:4820";

const COMMON = `[절대 제약 — 위반하면 결과 전체가 무효]
- **읽기 전용.** ~/.claude/settings.json, CLAUDE.md, 훅 스크립트, 스킬, 플러그인 설정을 절대 수정하지 마라.
- git commit·push 금지. Slack 전송·Jira/Confluence 쓰기 금지.
- 다른 Claude 세션에 SendMessage 금지. 실행 중인 세션을 kill 하지 마라.
- 관제탑은 GET 만. POST/DELETE 로 데이터를 바꾸지 마라.
- 근거 없는 단정 금지. 숫자는 반드시 어떤 쿼리·어떤 파일에서 나왔는지 함께 적어라.
- 측정하지 않은 것을 "개선된다"고 쓰지 마라. 추정이면 추정이라고 표시해라.`;

const IMPROVEMENTS = {
  type: "object",
  required: ["improvements", "unverified"],
  properties: {
    improvements: {
      type: "array",
      items: {
        type: "object",
        required: [
          "title",
          "problem",
          "evidence",
          "proposal",
          "expected_gain",
          "verify_how",
          "risk",
        ],
        properties: {
          title: { type: "string", description: "개선안 한 줄 제목" },
          problem: { type: "string", description: "실제로 관측된 문제. 가정이 아니라 관측" },
          evidence: {
            type: "string",
            description:
              '어떤 쿼리/파일/수치에서 나왔는지. 예: "GET /api/sessions 집계 결과 상위 3세션이 전체 토큰의 41%". 없으면 "실측 없음"',
          },
          proposal: {
            type: "string",
            description: "무엇을 어떻게 바꾸자는 것인가. 구체적으로. 파일·설정 키까지",
          },
          expected_gain: {
            type: "string",
            description: '기대 이득을 수치로. 근거 없으면 "정량 근거 없음"',
          },
          verify_how: {
            type: "string",
            description: "적용 후 이득을 어떻게 실측할 것인가. 이게 없으면 채택 불가",
          },
          risk: { type: "string", description: "이 변경이 망가뜨릴 수 있는 것" },
          effort: { type: "string", enum: ["S", "M", "L"], description: "적용 난이도" },
        },
      },
    },
    unverified: {
      type: "array",
      items: { type: "string" },
      description: "보려 했으나 데이터가 없어 못 본 것",
    },
  },
};

const VERDICT = {
  type: "object",
  required: ["target", "refuted", "reason"],
  properties: {
    target: { type: "string", description: "검증한 개선안 제목을 그대로 복사" },
    refuted: { type: "boolean" },
    reason: { type: "string" },
    counter_evidence: { type: "string" },
  },
};

const STATE = {
  type: "object",
  required: [
    "round",
    "status",
    "noChangeStreak",
    "adopted",
    "rejected",
    "openQuestions",
    "unexamined",
  ],
  properties: {
    round: { type: "number", description: "직전 라운드 + 1. 파일 없으면 1" },
    status: { type: "string", enum: ["active", "halted"] },
    noChangeStreak: { type: "number" },
    adopted: { type: "array", items: { type: "string" }, description: "이미 채택된 개선안 제목들" },
    rejected: {
      type: "array",
      items: { type: "string" },
      description: "반증으로 기각된 개선안 제목들",
    },
    openQuestions: { type: "array", items: { type: "string" }, description: "아직 못 본 각도" },
    // 스키마에 없으면 구조화 출력이 통째로 버린다 — 대기열이 매 라운드 유실된다.
    unexamined: {
      type: "array",
      items: { type: "string" },
      description:
        "지난 라운드가 반증 예산 부족으로 심사하지 못한 개선안 제목. 파일에 있으면 **반드시 그대로** 옮겨라",
    },
    note: { type: "string" },
  },
};

// ── Load ────────────────────────────────────────────────────────────────────
phase("Load");

const loaded = await agent(
  `이 트랙의 상태 파일을 읽어 구조화해 반환해라. **읽기만** 하고 아무것도 수정하지 마라.

## 상태 파일
${STATE_PATH}

## 절차
1. 파일이 있으면 Read 로 읽고 그대로 옮겨라. round 는 파일의 round + 1.
2. 없거나 깨져 있으면 부트스트랩: round=1, status="active", noChangeStreak=0,
   adopted=[], rejected=[], openQuestions=[], unexamined=[] 로 두고 note 에 "부트스트랩"이라 적어라.
2b. **unexamined 배열은 한 건도 빠뜨리지 말고 그대로 옮겨라.** 심사 대기열이므로 유실되면
   다음 라운드가 밀린 개선안을 영영 심사하지 못한다. 요약·축약하지 마라.
3. status 가 "halted" 면 그대로 halted 로 반환해라. 임의로 되살리지 마라.

${COMMON}`,
  { label: "load:state", phase: "Load", schema: STATE }
);

const st = loaded || {
  round: 1,
  status: "active",
  noChangeStreak: 0,
  adopted: [],
  rejected: [],
  openQuestions: [],
};
const ROUND = st.round || 1;
const adopted = st.adopted || [];
const rejected = st.rejected || [];
const known = [...adopted, ...rejected];
// 지난 라운드가 심사하지 못하고 남긴 대기열. known 에 넣으면 "다시 제안하지 마라" 필터에 걸려
// 영원히 심사를 못 받는다. 대신 프롬프트에 우선 과제로 주입하고 반증 예산을 이쪽에 먼저 배정한다.
const queued = st.unexamined || [];
// 매 라운드 제목 앞에 판정 태그가 새로 붙어 같은 후보가 신규로 보이는 것을 막는다.
// 대괄호 태그를 떼고 내용어 토큰만 남긴다. 제목이 다시 쓰여도 명사는 대개 살아남는다.
// 22자 prefix 일치는 실제로 안 맞았다 — biz-initiative 라운드 8 에서 대기열 10건이
// 전부 '신규' 로 오분류돼 대기열이 0 으로 비었다(항목은 각도로 살아남았지만 회계가 깨졌다).
const tokens = (t) =>
  new Set(
    String(t || "")
      .replace(/[\[【][^\]】]*[\]】]/g, " ")
      .split(/[^0-9A-Za-z가-힣]+/)
      .filter((w) => w.length >= 2)
      .map((w) => w.toLowerCase())
  );
const OVERLAP = A.queueOverlap || 0.5;
const wasQueued = (title) => {
  const a = tokens(title);
  if (!a.size) return false;
  return queued.some((q) => {
    const b = tokens(q);
    if (!b.size) return false;
    let hit = 0;
    for (const w of a) if (b.has(w)) hit += 1;
    return hit / Math.min(a.size, b.size) >= OVERLAP;
  });
};

if (st.status === "halted") {
  log(
    "이 트랙은 halted 상태다. 사람이 상태 파일의 status 를 active 로 되돌리기 전까지 돌지 않는다."
  );
  return {
    halted: true,
    reason: "이전 실행에서 자동 중단됨 — 사람 결정 대기",
    round: ROUND,
    statePath: STATE_PATH,
  };
}
if ((st.noChangeStreak || 0) >= HALT_STREAK) {
  log(`${st.noChangeStreak}라운드 연속 새 채택 0건. 더 팔 게 없다. 중단한다.`);
  return {
    halted: true,
    reason: `${st.noChangeStreak}라운드 연속 채택 0건`,
    round: ROUND,
    statePath: STATE_PATH,
  };
}
if (budget.total && budget.remaining() < MIN_BUDGET) {
  log(`남은 예산 ${Math.round(budget.remaining() / 1000)}k < 하한. 라운드를 열지 않는다.`);
  return { halted: true, reason: "예산 하한 미달", round: ROUND, statePath: STATE_PATH };
}

const KNOWN_BLOCK = known.length
  ? `\n## 이미 다룬 개선안 — 다시 제안하지 마라\n${known.map((k) => `- ${k}`).join("\n")}\n`
  : "\n## 이미 다룬 개선안\n(없음 — 첫 라운드)\n";

// 반증 예산은 라운드당 4건인데 Probe 4축은 매 라운드 15~20건을 낸다.
// 그대로 두면 대기열은 단조 증가한다(실측 18→15→20). 문턱을 넘으면 신규 발굴을 멈춘다.
const DRAIN_THRESHOLD = A.drainThreshold || 8;
const DRAIN = queued.length >= DRAIN_THRESHOLD;
if (DRAIN)
  log(
    `배수 모드 — 대기열 ${queued.length}건이 문턱 ${DRAIN_THRESHOLD} 이상이다. 이번 라운드는 신규 발굴을 멈추고 대기열만 심사한다.`
  );
const DRAIN_BLOCK = DRAIN
  ? `\n### ⚠ 이번 라운드는 배수(drain) 모드다 — **새 각도를 발굴하지 마라**\n` +
    `아래 대기열에서 네 축에 해당하는 것만 올려라. 새로 발굴한 것은 이번 라운드에 심사받지 못하므로\n` +
    `거기에 조사 시간을 쓰는 것은 낭비다. 대기열 항목의 **정량 근거를 채우는 데** 시간을 전부 써라.\n`
  : "";

const QUEUE_BLOCK = queued.length
  ? `\n## 지난 라운드가 심사하지 못하고 남긴 개선안 ${queued.length}건 — **이번 라운드 최우선**\n` +
    DRAIN_BLOCK +
    `기각된 것이 아니라 반증 예산이 모자라 심사 자체를 못 받았다.\n` +
    `**새 각도를 발굴하기 전에 네 축에 해당하는 것부터 다시 올려라.** 이미 판정 태그가 붙은 것은\n` +
    `그 판정을 근거와 함께 확정하거나 뒤집어라. 태그만 바꿔 다는 것은 진전이 아니다.\n` +
    `${queued.map((q) => `- ${q}`).join("\n")}\n`
  : "";

const CARRY = (st.openQuestions || []).length
  ? `\n## 이전 라운드가 남긴 미확인 각도 — 이번 라운드 우선 과제\n${st.openQuestions.map((q) => `- ${q}`).join("\n")}\n`
  : "";

log(
  `라운드 ${ROUND} 시작 — 채택 ${adopted.length} / 기각 ${rejected.length} / 미확인 각도 ${(st.openQuestions || []).length}, 무변화 연속 ${st.noChangeStreak || 0}회`
);

// ── Probe: 자기 계측 3축 + 외부 1축 ──────────────────────────────────────────
phase("Probe");

const AXES = [
  {
    key: "비용실측",
    prompt: `관제탑 API로 **어디서 토큰과 비용이 실제로 나가는지**를 세어라. 인상이 아니라 집계다.

## 데이터 원천
${DASH} (읽기 전용 GET). 사용 가능한 경로는 ${DASH}/api/openapi.json 을 먼저 받아 확인해라.
유용한 것들: /api/sessions, /api/agents, /api/events, /api/workflows/runs, /api/analytics 계열.
curl 로 받아 python3 로 집계해라. 응답이 크면 jq/python 으로 줄여서 봐라 — 원문을 통째로 읽지 마라.

## 반드시 셀 것
① 비용 상위 세션 10개와 그 세션이 전체에서 차지하는 비율
② 세션당 평균 토큰 대비 이상치(장시간 busy 세션, 워커 스폰형 세션)
③ 서브에이전트/워크플로우가 쓴 토큰 비중 — 메인 루프 대비
④ 컨텍스트 압축(Context Compaction) 발생 빈도와 그 직전 세션 길이
⑤ 모델별(Opus/Sonnet/Haiku) 사용 분포 — 저난도 작업에 고가 모델이 쓰이고 있는가

## 개선안으로 만들 것
"이 패턴을 이렇게 바꾸면 토큰이 N% 준다"는 형태로. 근거 수치를 evidence 에 반드시 넣어라.
verify_how 에는 "적용 후 같은 쿼리를 다시 돌려 비교" 같은 구체적 재측정 방법을 적어라.`,
  },
  {
    key: "실패패턴",
    prompt: `세션 전사와 이벤트에서 **반복되는 실패·재작업 패턴**을 찾아라. 한 번 난 오류가 아니라 반복되는 것만.

## 데이터 원천
- 관제탑 ${DASH} — 에러/APIError 이벤트, 훅 전달 실패, 중단된 워크플로우 런
- ~/.claude/projects/**/*.jsonl — 세션 전사. 크기가 크니 rg 로 패턴을 세라. 통째로 읽지 마라.

## 찾을 것
① 같은 도구가 반복 실패하는 지점 (권한 거부, 타임아웃, 잘못된 인자)
② 사용자가 같은 지시를 반복한 흔적 = 에이전트가 처음에 못 알아들은 것
③ 되돌린 작업 — 만들었다 지운 파일, revert, "아니야 다시"
④ 승인 대기로 만료된 요청 (cross-session 메시지 등)
⑤ 워크플로우 런 중 실패·중도 중단된 것과 그 사유

## 개선안으로 만들 것
CLAUDE.md 규칙 추가, 스킬 보완, 훅 추가, 권한 allowlist 조정 등 **구체적 처방**으로.
"프롬프트를 잘 쓰자" 같은 처방은 금지. 파일과 설정 키를 지목해라.`,
  },
  {
    key: "하네스감사",
    prompt: `이 사용자의 **워크플로우·스킬·설정 자체**를 감사해라. 실행 결과가 아니라 설계를 본다.

## 대상
- /Users/umos_geunu.baek/workspace/**/.claude/workflows/*.js (worktrees 제외)
- ~/.claude/skills/, ~/.claude/commands/, ~/.claude/CLAUDE.md
- ~/.claude/settings.json (읽기만! 절대 수정 금지)
- /Users/umos_geunu.baek/workspace/.fleet/registry/*.json

## 볼 것
① 워크플로우에 종료 조건이 없는 것 — 무한 반복 위험
② 배리어(parallel)를 썼지만 파이프라인이 맞는 곳 — 대기 낭비
③ 상태를 args 로만 받아 무인 실행이 불가능한 것
④ 같은 로직이 여러 파일에 복제된 것 (worktree 복제는 제외하고 판단)
⑤ 스킬/커맨드 중 서로 겹치거나 죽은 것
⑥ 훅이 매 턴 불필요하게 도는 것

## 개선안으로 만들 것
파일 경로와 라인을 지목하고, 어떻게 고칠지 코드 수준으로 적어라. 고치지는 마라 — 제안만.`,
  },
  {
    key: "외부기법",
    prompt: `외부에서 **Claude Code 운용을 실제로 개선한 기법**을 찾아라. 홍보 글이 아니라 측정치가 있는 것만.

## 조사 방법
browse CLI 를 써라. WebSearch/WebFetch 는 이 환경에서 불안정하다.
B=~/.claude/skills/gstack/browse/dist/browse
$B goto "https://www.google.com/search?q=<검색어>" 후 $B text.

## 찾을 것
① Anthropic 공식 문서·체인지로그의 최근 기능 중 이 사용자가 안 쓰고 있는 것
   (관제탑과 ~/.claude/settings.json 에서 무엇을 쓰는지 먼저 파악한 뒤 대조해라)
② 프롬프트 캐시·컨텍스트 관리로 실측 절감을 보고한 사례 — 반드시 숫자가 있는 것
③ 서브에이전트/워크플로우 오케스트레이션 패턴 중 실패율·시간을 측정해 비교한 자료
④ 훅·MCP 활용 사례 중 재현 가능한 것

## 금지
- 별점·인기만 근거인 것은 버려라. 측정치가 없으면 improvements 에 넣지 말고 unverified 에 적어라.
- 이 사용자가 이미 쓰고 있는 것을 "도입하자"고 제안하지 마라. 먼저 확인해라.`,
  },
];

// 각 축/질문에 반증 최소 1건을 보장한다. 이게 없으면 먼저 끝난 축이 전역 예산을
// 싹쓸이해 나머지는 구조적으로 심사 0건이 된다 — 배정 순서는 조사 완료 순서라
// 사실상 임의이고, 임의 순서가 커버리지를 정하면 안 된다.
axesLeft = AXES.length;
const probed = await pipeline(
  AXES,
  (a) =>
    agent(`${COMMON}\n${KNOWN_BLOCK}${QUEUE_BLOCK}${CARRY}\n## 담당 축: ${a.key}\n\n${a.prompt}`, {
      label: `probe:${a.key}`,
      phase: "Probe",
      schema: IMPROVEMENTS,
    }),
  (res, a) => {
    if (!res || !res.improvements || !res.improvements.length)
      return { axis: a.key, res, examined: [], verdicts: [], skipped: [] };
    // 이득을 주장하고, 아직 다루지 않은 것만 반증 대상.
    const fresh = res.improvements
      .filter((im) => im.expected_gain && im.expected_gain !== "정량 근거 없음")
      .filter((im) => !known.some((k) => k && (im.title.includes(k) || k.includes(im.title))));
    // 대기열에 있던 것을 앞으로 당긴다. 예산이 모자라면 신규가 아니라 **밀린 것**이 먼저 심사받아야
    // 대기열이 줄어든다. 순서만 바꾸고 아무것도 버리지 않는다.
    fresh.sort((x, y) => (wasQueued(y.title) ? 1 : 0) - (wasQueued(x.title) ? 1 : 0));
    // 반증 예산은 **축별이 아니라 전역**이다. 축별 상한이면 4축 × 3 = 12건이 되어
    // 트랙당 에이전트 상한을 두 배로 넘긴다. 예약은 await 전에 동기로 끝난다.
    axesLeft -= 1;
    // 뒤에 남은 축들의 최소 1건씩을 떼어놓고 남는 만큼만 이 축이 가져간다.
    const cap = Math.max(0, refuteLeft - axesLeft);
    const grant = Math.max(0, Math.min(fresh.length, MAX_REFUTE, cap));
    refuteLeft -= grant;
    const load = fresh.slice(0, grant);
    const skipped = fresh.slice(grant);
    if (skipped.length) {
      log(
        `⚠ ${a.key}: 반증 예산 소진으로 ${skipped.length}건 미심사 — ${skipped.map((im) => im.title).join(" / ")}`
      );
    }
    if (!load.length) return { axis: a.key, res, examined: [], verdicts: [], skipped };
    return parallel(
      load.map(
        (im) => () =>
          agent(
            `아래 개선안의 **이득 주장을 반증**해라. 지지하지 마라.\n\n` +
              `제목: ${im.title}\n관측된 문제: ${im.problem}\n근거: ${im.evidence}\n제안: ${im.proposal}\n` +
              `기대 이득: ${im.expected_gain}\n검증 방법: ${im.verify_how}\n위험: ${im.risk}\n\n` +
              `## 반증 점검표\n` +
              `1. 근거 수치가 실재하는가 — 같은 쿼리를 직접 다시 돌려 확인해라. 숫자가 안 맞으면 즉시 refuted.\n` +
              `2. 표본이 일반화되는가 — 세션 1~2개의 국소 현상을 전체로 부풀린 것은 아닌가.\n` +
              `3. 이미 적용돼 있지 않은가 — settings.json/CLAUDE.md/스킬을 실제로 열어 확인해라.\n` +
              `4. 이득이 측정 가능한가 — verify_how 가 공허하면(예: "체감이 좋아진다") refuted.\n` +
              `5. 위험이 이득보다 크지 않은가 — 모든 세션에 동시 적용되는 변경은 특히 엄격히.\n\n` +
              `**불확실하면 refuted=true 로 기울여라.** 안 고치는 비용보다 잘못 고치는 비용이 크다.\n` +
              `target 에는 위 제목을 그대로 복사해 넣어라.\n\n${COMMON}`,
            { label: `refute:${a.key}`, phase: "Refute", schema: VERDICT }
          )
      )
    ).then((vs) => ({ axis: a.key, res, examined: load, verdicts: vs.filter(Boolean), skipped }));
  }
);

const rows = probed.filter(Boolean);
const survived = [];
const killed = [];
const unexamined = [];
for (const r of rows) {
  const dead = new Set(r.verdicts.filter((v) => v.refuted).map((v) => v.target));
  // **심사받은 개선안만** 통과/탈락을 가른다. 정량 근거가 없어 반증 대상에서 빠진 것과
  // 예산이 모자라 못 본 것을 "통과"로 세면, 심사 면제가 심사 통과로 둔갑한다.
  for (const im of r.examined || []) {
    const isDead = [...dead].some((t) => t && (im.title.includes(t) || t.includes(im.title)));
    (isDead ? killed : survived).push({ ...im, axis: r.axis });
  }
  for (const im of r.skipped || [])
    unexamined.push({ ...im, axis: r.axis, reason: "반증 예산 소진" });
  // 정량 근거가 없어 반증조차 못 붙인 것들 — 통과가 아니라 '근거 부족'으로 따로 센다.
  for (const im of (r.res && r.res.improvements) || []) {
    if (!im.expected_gain || im.expected_gain === "정량 근거 없음")
      unexamined.push({ ...im, axis: r.axis, reason: "정량 근거 없음" });
  }
}
log(`반증 통과 ${survived.length} / 탈락 ${killed.length} / 미심사 ${unexamined.length}`);

// 제목 맨 앞 대괄호 태그에 **명시적 종결 문구**가 박힌 것은 심사 대기가 아니라 이미 결론이 난 기록이다.
// 그대로 두면 "미심사 N건" 을 부풀리고 다음 라운드 예산을 종결된 항목에 배정한다.
// 문구가 애매한 것은 건드리지 않고 대기열에 남긴다 — 덜 닫는 쪽이 안전하다.
const CLOSED_MARKS = [
  "닫는다",
  "각도 종료",
  "하지 말 것",
  "폐기하라",
  "채택하지 마라",
  "신규 제안 아님",
  "가드레일",
  "확정·수정완료",
  "확정·미수정",
];
const isClosed = (t) => {
  const tag = (String(t || "").match(/^\s*\[([^\]]*)\]/) || [])[1] || "";
  return CLOSED_MARKS.some((m) => tag.includes(m));
};
const allUnexTitles = unexamined.map((k) => k.title);
const closedTitles = allUnexTitles.filter(isClosed);
let openTitles = allUnexTitles.filter((t) => !isClosed(t));
// 배수 모드의 신규 발굴분은 심사 대기열에 넣지 않는다 — 넣으면 배수가 상쇄돼 영원히 안 줄어든다.
let deferredAngles = [];
if (DRAIN) {
  deferredAngles = openTitles.filter((t) => !wasQueued(t));
  openTitles = openTitles.filter(wasQueued);
  if (deferredAngles.length)
    log(
      `배수 모드: 신규 ${deferredAngles.length}건은 대기열이 아니라 미확인 각도로 넘긴다(버리지 않는다).`
    );
}
if (closedTitles.length) {
  log(
    `미심사 ${allUnexTitles.length}건 중 ${closedTitles.length}건은 종결 기록이다 — 기각으로 보낸다. 실제 큐는 ${openTitles.length}건.`
  );
}

// ── Converge ────────────────────────────────────────────────────────────────
phase("Converge");

const CONVERGE = {
  type: "object",
  required: ["adopt", "nextOpenQuestions", "recommendHalt", "digest"],
  properties: {
    adopt: {
      type: "array",
      description: "채택. 검증 방법이 구체적이고 위험이 통제되는 것만. 없으면 빈 배열",
      items: {
        type: "object",
        required: ["title", "proposal", "verify_how", "effort", "priority"],
        properties: {
          title: { type: "string" },
          proposal: { type: "string" },
          verify_how: { type: "string" },
          effort: { type: "string" },
          priority: { type: "string", enum: ["now", "next", "someday"] },
        },
      },
    },
    nextOpenQuestions: {
      type: "array",
      items: { type: "string" },
      description: "다음 라운드가 볼 각도. 줄이는 방향으로",
    },
    recommendHalt: { type: "boolean", description: "더 팔 게 없으면 true" },
    digest: { type: "string", description: '사람이 아침에 읽을 요약 마크다운. 첫 줄에 "채택 N건"' },
  },
};

const synthesis = await agent(
  `아래는 반증을 견딘 Claude Code 개선안들이다. 채택 여부를 판정해라.

## 라운드 ${ROUND} / 무변화 연속 ${st.noChangeStreak || 0}회
## 반증 통과 (${survived.length})
${JSON.stringify(survived, null, 1)}

## 반증으로 탈락 (${killed.length})
${JSON.stringify(
  killed.map((k) => ({ title: k.title, axis: k.axis })),
  null,
  1
)}

## 심사받지 못한 것 (${unexamined.length}) — 통과가 **아니다**
${JSON.stringify(
  unexamined.map((k) => ({ title: k.title, axis: k.axis, reason: k.reason })),
  null,
  1
)}
절대 채택하지 마라. '정량 근거 없음'인 것은 다음 라운드가 **근거부터 재고 오도록**
nextOpenAngles 에 "무엇을 세어야 하는가" 형태로 올려라. digest 에 "미심사 N건"을 적어라.

## 이미 채택된 것 (중복 금지)
${JSON.stringify(adopted, null, 1)}

## 데이터가 없어 못 본 것
${JSON.stringify(
  rows.flatMap((r) => (r.res && r.res.unverified) || []),
  null,
  1
)}

[채택 기준 — 전부 만족해야 adopt]
1. problem 이 **관측**이다. 가정이 아니다.
2. evidence 에 실제 수치/파일 경로가 있다.
3. verify_how 가 적용 후 재측정 가능한 구체적 절차다.
4. risk 가 명시돼 있고, 되돌릴 수 있다.
5. 이미 채택된 것과 중복되지 않는다.

[지침]
- 하나도 기준을 못 넘으면 adopt 는 빈 배열이다. 채우려고 기준을 낮추지 마라.
- priority: now = 이번 주 적용, next = 다음 스프린트, someday = 조건이 갖춰지면.
- nextOpenQuestions 에는 위 "못 본 것"을 반드시 반영해라.
- digest 첫 줄은 "채택 N건". 그 아래 채택안마다 한 줄 요약 + 적용 방법.
- **적용은 사람이 한다.** digest 에 "제가 적용했습니다" 같은 표현을 쓰지 마라.`,
  { label: "converge", phase: "Converge", schema: CONVERGE }
);

const sy = synthesis || { adopt: [], nextOpenQuestions: [], recommendHalt: false, digest: "" };
const nAdopt = (sy.adopt || []).length;
// 무변화 연속은 **고갈**을 세는 지표다. 심사 대기열이 남아 있는데 채택이 0건인 것은
// 고갈이 아니라 반증 예산 부족(굶주림)이다. 둘을 같이 세면, 후보가 쌓여 있는 트랙을
// "더 팔 게 없다"며 멈춰 세운다 — 실제로 라운드 3에서 그렇게 멈췄다.
// ★ 이 루프가 라운드 4 에서 스스로 진단한 결함(반증자는 틀리게 기각했다):
// 이전 판은 `starved = unexamined.length > 0` 이었는데 미심사는 매 라운드 >0 이었다
// (라운드 2:18 · 3:15 · 4:20). 그래서 streak 가 영원히 0 이고 **자동 중단이 도달 불가능**했다.
// 진전의 정의를 '대기열이 실제로 줄었는가' 로 바꾼다. 0 까지 비는 것은 최대 진전이다.
const priorQueue = queued.length;
const drained = priorQueue > 0 && openTitles.length < priorQueue;
const nextStreak = nAdopt > 0 || drained ? 0 : (st.noChangeStreak || 0) + 1;
if (nAdopt === 0 && drained) {
  log(
    `채택 0건이지만 대기열이 ${priorQueue} → ${openTitles.length} 로 줄었다 — 진전이므로 무변화로 세지 않는다.`
  );
} else if (nAdopt === 0) {
  log(
    `채택 0건이고 대기열도 ${priorQueue} → ${openTitles.length} — 진전 없음으로 세고 연속 ${nextStreak}회.`
  );
}
const willHalt = sy.recommendHalt === true || nextStreak >= HALT_STREAK;

log(
  `라운드 ${ROUND} 종료 — 채택 ${nAdopt}건, 무변화 연속 ${nextStreak}회${willHalt ? " → 다음 실행부터 중단" : ""}`
);

// ── Persist ─────────────────────────────────────────────────────────────────
phase("Persist");

await agent(
  `개선 루프의 상태를 파일에 기록해라. 다음 무인 실행이 이어서 돌기 위한 유일한 연결고리다.

## 1) 상태 파일 덮어쓰기
경로: ${STATE_PATH} (상위 디렉터리 없으면 mkdir -p)
아래 JSON 을 그대로 쓰되, updated 키를 추가하고 그 값은 'date -Iseconds' 를 실행해 얻은 실제 시각으로 채워라.

${JSON.stringify(
  {
    track: "claude-improvement",
    round: ROUND,
    status: willHalt ? "halted" : "active",
    haltReason: willHalt
      ? sy.recommendHalt
        ? "종합 단계가 소진 판정"
        : `${nextStreak}라운드 연속 채택 0건`
      : "",
    noChangeStreak: nextStreak,
    adopted: [...adopted, ...(sy.adopt || []).map((x) => x.title)].slice(-200),
    rejected: [...rejected, ...killed.map((k) => k.title), ...closedTitles].slice(-200),
    // 미심사는 rejected 에 넣지 않는다 — 넣으면 known 필터에 걸려 영원히 다시 발굴되지 않는다.
    unexamined: openTitles.slice(-50),
    openQuestions: [...(sy.nextOpenQuestions || []), ...deferredAngles].slice(-40),
  },
  null,
  2
)}

## 2) 일자별 다이제스트
디렉터리: ${DIGEST_DIR} / 파일명: 오늘 날짜 YYYY-MM-DD.md ('date +%F' 로 확인).
이미 있으면 덮어쓰지 말고 **이어 붙여라**. 붙일 내용:

### 라운드 ${ROUND} — 채택 ${nAdopt}건
${sy.digest || "(종합 실패)"}

## 3) 개선안 대장 갱신
파일: ${LEDGER} (없으면 생성)
이번 라운드에 채택된 것들을 체크박스 항목으로 **추가**해라. 기존 항목은 건드리지 마라.
형식: - [ ] (priority) 제목 — 적용방법 / 검증: verify_how
채택안 원본:
${JSON.stringify(sy.adopt || [], null, 1)}

## 금지
- ~/.claude/settings.json, CLAUDE.md, 훅, 스킬을 **절대 수정하지 마라**. 이 루프는 제안만 한다.
- git commit·push 금지. Slack·Jira·Confluence 전송 금지.
- 위 3개 파일 외에는 아무것도 만들지도 고치지도 마라.`,
  { label: "persist:state", phase: "Persist" }
);

return {
  round: ROUND,
  adopt: sy.adopt || [],
  killed: killed.map((k) => k.title),
  noChangeStreak: nextStreak,
  halted: willHalt,
  digest: sy.digest,
  statePath: STATE_PATH,
};
