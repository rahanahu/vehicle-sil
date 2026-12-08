// 実行の画面を操る手順（e2e/run.spec.ts と、本物のランチャーで動かす e2e/real/ が使う）。
import { Locator, Page, expect } from '@playwright/test';
import { buildProtocolExample } from '@vehicle-sil/gui-client/testing';
import { guiToken } from './gui-server';
import { scaled } from './timeouts';

/** プロトコルの例（名前は拡張子なし）。偽の通知を差し込む試験が、形を作らずに使う。 */
export function protocolExample(name: string): unknown {
  return buildProtocolExample(name);
}

/** ランチャーの 1 回の実行の上限（流し直すランチャーは、録った時間を縮めて流す。本物の例の ECU はもっと速い）。 */
export const RUN_TIMEOUT = scaled(20_000);

/** 画面の言語。試験は日本語（元の言語）で書く。英語の試験（i18n.spec.ts）は、ブラウザの言語を変えて en を渡す。 */
export type Language = 'ja' | 'en';

/** 手順が探す画面の言葉。 */
export const WORDS = {
  ja: {
    run: '実行',
    title: '実行 - vehicle-sil',
    configFile: '構成ファイル',
    recheck: '照合し直す',
    start: '開始',
    syncing: 'サーバーと揃うまで',
    subtabOverview: '実行・シナリオ',
    subtabLogs: 'ログ',
    subtabDiagnostics: 'チェック・状態',
  },
  en: {
    run: 'Run',
    title: 'Run - vehicle-sil',
    configFile: 'Configuration file',
    recheck: 'Check again',
    start: 'Start',
    syncing: 'in sync with the server',
    subtabOverview: 'Overview / Scenario',
    subtabLogs: 'Logs',
    subtabDiagnostics: 'Check & Status',
  },
} as const;

/** ブラウザの言語（Playwright の locale）から、画面の言語。 */
export const languageOf = (locale: string | undefined): Language =>
  locale?.startsWith('en') ? 'en' : 'ja';

export async function openRun(page: Page, language: Language = 'ja'): Promise<void> {
  await page.goto(`/#token=${guiToken()}`);
  await expect(page.getByRole('heading', { level: 1, name: WORDS[language].run })).toBeVisible();
  await expect(page).toHaveTitle(WORDS[language].title);
}

/** 状態の帯の開始のボタン。 */
export function startButton(page: Page) {
  return page.getByTestId('start');
}

/** 状態の帯の停止のボタン。開始とは別の要素で、いつも開始の後ろにある。 */
export function stopButton(page: Page) {
  return page.getByTestId('stop');
}

/**
 * ボタンを押す: 押せるようになり、押せるようになったばかりの間（押しても何もしない）が過ぎてから押す。
 * Playwright の click は aria-disabled の間は待つが、その間は待たない。
 */
export async function press(button: Locator): Promise<void> {
  await expect(button).not.toHaveAttribute('aria-disabled', 'true');
  await expect(button).toHaveAttribute('data-armed', 'true');
  await button.click();
}

/** 選んでいる構成ファイル（mat-select の表示。選択肢の一覧も mat-select の中に描かれるので、表示の部分だけ）。 */
export function chosenFile(page: Page, language: Language = 'ja') {
  return page
    .getByRole('combobox', { name: WORDS[language].configFile })
    .locator('.mat-mdc-select-value-text');
}

/**
 * 画面がサーバーと揃うまで待つ（つながって、再送の知らせが全部届いた）。前の実行の結果の欄は、揃うときに描かれて、
 * その下の構成ファイルの欄を押し下げる。開いた選択肢の一覧は欄といっしょに画面の外へ動き、押せなくなるので、
 * 開く前に揃うのを待つ。
 */
export async function inSync(page: Page, language: Language = 'ja'): Promise<void> {
  await expect(page.getByTestId('connection')).toHaveText('', { timeout: scaled(10_000) });
  // 開始のボタンと理由（揃うまでは「サーバーと揃うまで」）は同じ部品が描く
  await expect(startButton(page)).toBeVisible();
  await expect(
    page.getByTestId('blocked').filter({ hasText: WORDS[language].syncing }),
  ).toHaveCount(0);
}

/**
 * mat-select を開いて項目を選び、閉じるアニメーションの完了（overlay の破棄）まで待つ。
 *
 * Angular Material 22 の mat-select は popover="inline" で overlay / backdrop をホスト要素の内側に
 * 描くため、close() 直後（~100ms の _mat-select-exit アニメーション中）に <mat-select> 自体を
 * 再度 click すると、Playwright は内側の .cdk-overlay-backdrop を対象の子要素とみなして待機せずに
 * backdrop をクリックしてしまい、open() が呼ばれずに旧 panel の破棄後にハングする。
 * 開閉前後で .mat-mdc-select-panel の破棄を待ち、popover の兄弟である .mat-mdc-select-trigger を
 * クリックすることでこの競合を防ぐ。
 */
export async function selectOption(
  page: Page,
  select: Locator,
  option: string | RegExp,
  options?: { exact?: boolean },
): Promise<void> {
  const panel = page.locator('.mat-mdc-select-panel');
  await expect(panel).toHaveCount(0);
  await select.locator('.mat-mdc-select-trigger').click();
  await expect(select).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  await page.getByRole('option', { name: option, ...options }).click();
  await expect(panel).toHaveCount(0);
}

/** 実行画面のサブタブ名。 */
export type RunSubTab = 'overview' | 'logs' | 'diagnostics';

/** 実行画面のサブタブを切り替える。 */
export async function selectRunTab(page: Page, tab: RunSubTab): Promise<void> {
  const button = page.getByTestId(`run-subtab-${tab}`);
  if ((await button.getAttribute('aria-selected')) !== 'true') {
    await button.click();
  }
  await expect(button).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId(`run-tabpanel-${tab}`)).toBeVisible();
}

/** 構成ファイルカード内の「詳細オプション」を開く（すでに開いていればそのまま）。 */
export async function openAdvancedOptions(page: Page): Promise<Locator> {
  await selectRunTab(page, 'overview');
  const details = page.getByTestId('advanced-options');
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) {
    await page.getByTestId('advanced-options-summary').click();
  }
  await expect.poll(() => details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  return details;
}

/** 構成ファイルを選び、その照合の結果が出るまで待つ。 */
export async function choose(page: Page, file: string, language: Language = 'ja'): Promise<void> {
  await inSync(page, language);
  await selectRunTab(page, 'overview');
  const select = page.getByRole('combobox', { name: WORDS[language].configFile });
  await expect(select).toBeEnabled();
  if ((await chosenFile(page, language).textContent())?.trim() !== file) {
    const checked = page.waitForResponse(
      (r) => r.url().endsWith('/api/check') && r.request().postDataJSON().file === file,
    );
    await selectOption(page, select, file, { exact: true });
    await checked;
  }
  await expect(chosenFile(page, language)).toHaveText(file);
  await expect(page.getByTestId('check-outcome')).toBeAttached();
  await expect(
    page.getByTestId('check-card').locator('button', { hasText: WORDS[language].recheck }),
  ).toBeEnabled();
}

/** 始めて、サーバーが付けた実行の識別子を返す。 */
export async function start(page: Page): Promise<string> {
  await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  await expect(startButton(page)).toHaveAttribute('data-armed', 'true');
  const response = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  await startButton(page).click();
  const answer = await response;
  expect(answer.status()).toBe(200);
  return ((await answer.json()) as { run_id: string }).run_id;
}

/** サーバーの要約の、試験が見る部分。 */
export interface ServerSession {
  id: string;
  state: string;
  stop: string;
  launcher: { running: boolean };
  [key: string]: unknown;
}

/** サーバーのいまの要約（画面を通さずに API で読む。試験の確かめ用）。 */
export async function serverSession(page: Page): Promise<ServerSession | null> {
  const response = await page.request.get('api/session', {
    headers: { Authorization: `Bearer ${guiToken()}` },
  });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { session: ServerSession | null }).session;
}

/**
 * 画面を通さずに、サーバーの実行を止めて終わるまで待つ（順に止め、3 秒で終わらなければ待たずに止める）。
 * 前の試験の後始末と、画面に偽の通知を差し込んだ試験の後始末に使う。
 */
export async function stopOnServer(page: Page, options: { force?: boolean } = {}): Promise<void> {
  const current = await page.request.get('api/session', {
    headers: { Authorization: `Bearer ${guiToken()}` },
  });
  expect(current.status()).toBe(200);
  const { instance, session } = (await current.json()) as {
    instance: string;
    session: ServerSession | null;
  };
  if (!session || session.state !== 'running') return;
  const headers = { Authorization: `Bearer ${guiToken()}`, Origin: new URL(page.url()).origin };
  const ended = async () => (await serverSession(page))?.state !== 'running';
  const passes =
    options.force || session.stop !== 'none'
      ? ([[true, RUN_TIMEOUT]] as const)
      : ([
          [false, 3000],
          [true, RUN_TIMEOUT],
        ] as const);
  for (const [force, timeout] of passes) {
    await page.request.post('api/stop-session', {
      headers,
      data: { run_id: session.id, instance, force },
    });
    try {
      await expect.poll(ended, { timeout }).toBe(true);
      return;
    } catch (error) {
      if (force) throw error;
    }
  }
}

export function result(page: Page, session: string) {
  return page.locator(`[data-testid="result-card"][data-session="${session}"]`);
}

/** Poll `/api/session` until the run is confirmed paused in scenario handover with no final result. */
export async function expectHandoverPausedSession(
  page: Page,
  baseUrl: string,
  token: string,
): Promise<void> {
  await expect
    .poll(async () => {
      const resp = await page.request.get(new URL('api/session', baseUrl).href, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok()) return null;
      const json = (await resp.json()) as {
        session: {
          state: string;
          result: unknown;
          launcher_state: {
            paused?: boolean | null;
            handed_over?: boolean;
            allowed?: { step?: { ok?: boolean } };
          } | null;
          scenario: { handed_over: boolean } | null;
        } | null;
      };
      return json.session
        ? {
            state: json.session.state,
            paused: json.session.launcher_state?.paused === true,
            canStep: json.session.launcher_state?.allowed?.step?.ok === true,
            handedOver:
              json.session.scenario?.handed_over === true &&
              json.session.launcher_state?.handed_over === true,
            hasResult: json.session.result !== null,
          }
        : null;
    })
    .toEqual({ state: 'running', paused: true, canStep: true, handedOver: true, hasResult: false });
}

/** 前の試験のセッションが動いていたら止め（サーバーの API で）、画面がそれを映すまで待つ。 */
export async function stopIfRunning(page: Page, language: Language = 'ja'): Promise<void> {
  await expect(page.getByTestId('connection')).toHaveText('', { timeout: scaled(10_000) });
  if ((await serverSession(page))?.state === 'running') await stopOnServer(page);
  await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true', {
    timeout: RUN_TIMEOUT,
  });
  await inSync(page, language);
}
