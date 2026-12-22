// デスクトップレイアウト(幅 900px 以上): 上部バー / 左サイドバー / 中央ターミナル / 右パネル
// 中央はセッション / ゲーム / リポジトリ / PR / スキル / MCP(セッション以外の表示中は右パネルを畳んで中央を広げる)
import { useEffect, useState } from 'react';
import { enterTermFull, exitTermFull, setTermFullAvailable, useTermFull, wireTermFull } from '../termFull';
import type { SessionInfo } from '@cc-hub/shared';
import { type RightTab, orderedSessions, useHub } from '../store';
import { TopBar } from './TopBar';
import { SessionList, SortControl } from './SessionList';
import { SessionPane } from './SessionPane';
import { ShellScreen } from './Shell';
import { AgentTree } from './AgentTree';
import { SessionDetails } from './SessionDetails';
import { LauncherBar } from './Launchers';
import { ApprovalList, useApprovalCount } from './Approval';
import { useClaudeDeploysInFlight } from './Deploy';
import { SettingsScreen } from './Settings';
import { StatusBadge, WhereTag } from './common';
import { GameView } from './GameView';
import { RegisterRepoForm, RepoListPage, RepoPage, SidebarRepos } from './Repos';
import { PrScreen, SidebarPrs } from './Prs';
import { SessionGit } from './SessionGit';
import { SkillsView } from './Skills';
import { McpView } from './Mcp';
import { MediaPanel } from './MediaViewer';
import { PowerShellButton, TakeoverButton } from './Handoff';
import { useScopeCwd } from '../ext';
import { ProjectScreen } from './Project';
import { HomeScreen } from './Home';
import { HistoryView } from './History';
import { TOP_ORDER } from './TopBar';
import { Overview } from './Overview';
import { isMod, useMediaQuery } from '../util';
import { PanelHandle, SideSplitHandle, usePanelWidths } from './PanelResize';
import { canPopout, closePopout, popoutSession, usePoppedOut } from '../popout';

function ApprovalDrawer() {
  const open = useHub((s) => s.approvalDrawer);
  const setOpen = useHub((s) => s.setApprovalDrawer);
  const openSession = useHub((s) => s.open);
  // Claude のアップロード申請と、承認後に進んでいるアップロードも数える(進み具合を見ている間は閉じない)
  const pending = useApprovalCount() + useClaudeDeploysInFlight().filter((d) => d.state !== 'done' && d.state !== 'failed').length;
  // 最後の承認に答えて空になったら、少し間を置いて自動で閉じる(空のドロワーが出しっぱなしになるのを防ぐ)
  useEffect(() => {
    if (!open || pending > 0) return;
    const t = setTimeout(() => setOpen(false), 1200);
    return () => clearTimeout(t);
  }, [open, pending, setOpen]);
  // Esc で閉じる
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);
  if (!open) return null;
  return (
    <>
      <div className="drawer-backdrop" onClick={() => setOpen(false)} />
      <aside className="drawer" aria-label="承認キュー">
        <div className="drawer-head">
          <h2>承認キュー</h2>
          <button className="icon-btn" onClick={() => setOpen(false)} aria-label="閉じる">
            ✕
          </button>
        </div>
        <div className="drawer-body">
          <ApprovalList
            onOpen={(id) => {
              openSession(id);
              setOpen(false);
            }}
          />
        </div>
      </aside>
    </>
  );
}

const RIGHT_TABS: { id: RightTab; label: string }[] = [
  { id: 'details', label: '詳細' },
  { id: 'media', label: 'メディア' },
  { id: 'skills', label: 'スキル' },
  { id: 'mcp', label: 'MCP' },
];

/** 右パネル: 詳細(エージェント / ブランチ / セッション)・メディア(画像・動画・3D)・スキル・MCP のタブ */
function RightPanel({ session }: { session: SessionInfo }) {
  const tab = useHub((s) => s.rightTab);
  const setTab = useHub((s) => s.setRightTab);
  return (
    <>
      <div className="rp-tabs" role="tablist" aria-label="右パネル">
        {RIGHT_TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`rp-tab ${tab === t.id ? 'on' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'media' ? (
        <MediaPanel key={session.id} session={session} />
      ) : tab === 'skills' ? (
        <SkillsView cwd={session.cwd} compact />
      ) : tab === 'mcp' ? (
        <McpView cwd={session.cwd} compact />
      ) : (
        <>
          <AgentTree session={session} />
          <SessionGit session={session} />
          <SessionDetails session={session} />
        </>
      )}
    </>
  );
}

/** サイドバー下部のナビ(スキル / MCP / ゲーム) */
function SideNav() {
  const view = useHub((s) => s.deskView);
  const setView = useHub((s) => s.setDeskView);
  const item = (v: 'skills' | 'mcp' | 'game' | 'shell', label: string, ico: string) => (
    <button
      className={`side-nav-btn ${view === v ? 'on' : ''}`}
      aria-current={view === v ? 'page' : undefined}
      onClick={() => setView(view === v ? 'session' : v)}
    >
      <span className="side-nav-ico" aria-hidden="true">
        {ico}
      </span>
      {label}
    </button>
  );
  return (
    <nav className="sidebar-foot side-nav" aria-label="その他の画面">
      {item('skills', 'スキル', '✦')}
      {item('mcp', 'MCP', '⛁')}
      {item('game', 'ゲーム', '▶')}
      {item('shell', '端末', '›_')}
    </nav>
  );
}

/** セッションの上部のヘッダー(名前・状態・ブランチ・ボタン)。親のウィンドウと別ウィンドウで共用 */
function SessionHeader({ session, fontCtl, popped }: { session: SessionInfo; fontCtl: React.ReactNode; popped?: boolean }) {
  const repo = useHub((s) => (session.repoId ? s.repos[session.repoId] : undefined));
  return (
    <div className="pane-head">
      <span className="pane-name" title={session.name}>
        {session.name}
      </span>
      <StatusBadge status={session.status} />
      <WhereTag session={session} />
      {session.branch ? (
        <span className="pane-branch mono" title={`${repo ? `${repo.id} / ` : ''}${session.branch}\n${session.cwd}`}>
          {repo && <span className="pane-repo">{repo.name}</span>}
          {session.branch}
        </span>
      ) : (
        <span className="pane-cwd mono" title={session.cwd}>
          {session.cwd}
        </span>
      )}
      <span className="spacer" />
      <LauncherBar session={session} />
      {session.managed ? (
        <PowerShellButton session={session} className="btn ghost sm head-act" />
      ) : (
        <TakeoverButton session={session} className="btn primary sm head-act" />
      )}
      {session.managed && (
        <button className="btn ghost sm head-act" title="ターミナルだけを画面いっぱいに表示します(F11 で切り替え)" onClick={enterTermFull}>
          ⛶ 全画面
        </button>
      )}
      {popped ? (
        <button className="btn ghost sm head-act" title="このウィンドウを閉じて、元のウィンドウに戻します" onClick={() => closePopout(session.id)}>
          ↩ 元のウィンドウに戻す
        </button>
      ) : (
        canPopout() && (
          <button
            className="btn ghost sm head-act"
            title="このセッションを別のウィンドウで開きます(左の一覧の行をウィンドウの外へドラッグしても開けます)"
            onClick={() => popoutSession(session.id)}
          >
            ⧉ 別ウィンドウ
          </button>
        )
      )}
      {fontCtl}
    </div>
  );
}

/** ターミナルだけの全画面のとき: 上端にマウスを持っていくと出る「全画面を終了」 */
function TermFullExit() {
  const [hint, setHint] = useState(true);
  useEffect(() => {
    // ボタンから入ってもすぐ打てるように、ターミナルにフォーカスを戻す
    document.querySelector<HTMLElement>('.term-stack .xterm-helper-textarea')?.focus();
    const t = setTimeout(() => setHint(false), 2500);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className={`term-full-exit ${hint ? 'show' : ''}`}>
      <button className="btn sm" onClick={exitTermFull} title="元の表示に戻します">
        全画面を終了 <span className="kbd">F11</span>
      </button>
    </div>
  );
}

/** ターミナルを出しているかを全画面モードに伝え、全画面なら外枠に印を付ける */
function useTermFullFrame(showingTerm: boolean): boolean {
  const full = useTermFull();
  useEffect(wireTermFull, []);
  useEffect(() => setTermFullAvailable(showingTerm), [showingTerm]);
  return full && showingTerm;
}

/** 別ウィンドウ(?popout=<id>): そのセッションだけを表示する。× で閉じると親のウィンドウに戻る */
export function PopoutApp({ id }: { id: string }) {
  const session = useHub((s) => s.sessions[id]);
  const loaded = useHub((s) => s.loaded);
  const full = useTermFullFrame(!!session?.managed);
  useEffect(() => {
    document.title = session ? `${session.name} — CC Hub` : 'CC Hub';
  }, [session?.name]);
  return (
    <div className={`desk popout-app ${full ? 'term-full' : ''}`}>
      {full && <TermFullExit />}
      <main className="center">
        {session ? (
          <SessionPane key={session.id} session={session} desktop header={(fontCtl) => <SessionHeader session={session} fontCtl={fontCtl} popped />} />
        ) : (
          <div className="empty big empty-state">
            {loaded ? (
              <>
                <p className="empty-title">セッションが見つかりません</p>
                <p className="empty-desc">一覧から削除されたか、まだ読み込めていません。</p>
                <button className="btn" onClick={() => closePopout(id)}>
                  閉じて元のウィンドウに戻る
                </button>
              </>
            ) : (
              '読み込み中…'
            )}
          </div>
        )}
      </main>
    </div>
  );
}

/** 親のウィンドウで、別ウィンドウに出しているセッションを選んだときの表示 */
function PoppedOutPlaceholder({ session }: { session: SessionInfo }) {
  return (
    <div className="empty big empty-state popped-out">
      <svg className="empty-ico" width="44" height="44" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="7" width="13" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M9 4h9a2 2 0 0 1 2 2v9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      <p className="empty-title">「{session.name}」は別のウィンドウで開いています</p>
      <p className="empty-desc">別ウィンドウの × で閉じると、ここに戻ります。</p>
      <div className="popped-acts">
        <button className="btn primary" onClick={() => popoutSession(session.id)}>
          そのウィンドウを表示
        </button>
        <button className="btn" onClick={() => closePopout(session.id)}>
          ここに戻す
        </button>
      </div>
    </div>
  );
}

export function DesktopApp() {
  const selectedId = useHub((s) => s.selectedId);
  const session = useHub((s) => (s.selectedId ? s.sessions[s.selectedId] : undefined));
  const poppedOut = usePoppedOut();
  const loaded = useHub((s) => s.loaded);
  const openSession = useHub((s) => s.open);
  const view = useHub((s) => s.deskView);
  const repoRoute = useHub((s) => s.repoRoute);
  const scopeCwd = useScopeCwd();

  // ⌘1..9(Windows は Ctrl): セッション切替(一覧に表示している順) / ⌘⇧A: 承認キュー
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Alt+1〜4: 上部の大分類(プロジェクト / セッション / 履歴 / PR)
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const m = /^Digit([1-4])$/.exec(e.code) ?? /^([1-4])$/.exec(e.key);
        if (m) {
          e.preventDefault();
          e.stopPropagation();
          useHub.getState().setTopView(TOP_ORDER[parseInt(m[1], 10) - 1]);
        }
        return;
      }
      if (!isMod(e) || e.altKey) return;
      // ⌘0: 全体 ⇄ 選んでいるセッション
      if (e.key === '0' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        const st = useHub.getState();
        st.setDeskView(st.deskView === 'overview' ? 'session' : 'overview');
        return;
      }
      if (/^[1-9]$/.test(e.key) && !e.shiftKey) {
        const st = useHub.getState();
        const s = orderedSessions(st.sessions, st.repos, st.worktrees, st.sortOpts, st.sessionGroups)[parseInt(e.key, 10) - 1];
        if (s) {
          e.preventDefault();
          e.stopPropagation();
          st.open(s.id);
        }
      } else if (e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        e.preventDefault();
        e.stopPropagation();
        const st = useHub.getState();
        st.setApprovalDrawer(!st.approvalDrawer);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // セッション以外(リポジトリ / PR / スキル / MCP)の表示中は右パネルを畳んで中央を広げる
  const wide = view !== 'session' && view !== 'game';
  const setTopView = useHub((s) => s.setTopView);
  // 縦長の画面(縦モニター)では右パネルをターミナルの下に置く
  const portrait = useMediaQuery('(orientation: portrait)') && !wide;
  const panels = usePanelWidths(!wide, portrait);
  const full = useTermFullFrame(view === 'session' && !!session?.managed && !poppedOut.includes(session.id));

  return (
    <div className={`desk ${full ? 'term-full' : ''}`}>
      {full && <TermFullExit />}
      <TopBar />
      <div className={`desk-body ${wide ? 'wide' : ''} ${portrait ? 'portrait' : ''}`} ref={panels.bodyRef} style={panels.style}>
        <PanelHandle which="side" width={panels.side} set={panels.set} />
        {!wide &&
          (portrait ? (
            <PanelHandle which="bottom" width={panels.bottom} set={panels.set} />
          ) : (
            <PanelHandle which="right" width={panels.right} set={panels.set} />
          ))}
        <aside className="sidebar">
          <div className="side-head">
            <span className="side-head-title">セッション</span>
            <SortControl />
          </div>
          <SessionList onPick={openSession} activeOnlyInSessionView={view !== 'session'} />
          <SideSplitHandle />
          <SidebarPrs />
          <SidebarRepos />
          <SideNav />
        </aside>
        <main className="center">
          {view === 'overview' ? (
            <Overview />
          ) : view === 'game' ? (
            <GameView />
          ) : view === 'shell' ? (
            <ShellScreen />
          ) : view === 'home' || (view === 'repos' && repoRoute.page === 'list') ? (
            <div className="repo-scroll">
              <HomeScreen />
            </div>
          ) : view === 'settings' ? (
            <div className="repo-scroll">
              <SettingsScreen />
            </div>
          ) : view === 'history' ? (
            <HistoryView />
          ) : view === 'project' ? (
            <ProjectScreen />
          ) : view === 'skills' ? (
            <div className="repo-scroll">
              <div className="repo-page ext-page">
                <SkillsView cwd={scopeCwd} />
              </div>
            </div>
          ) : view === 'mcp' ? (
            <div className="repo-scroll">
              <div className="repo-page ext-page">
                <McpView cwd={scopeCwd} />
              </div>
            </div>
          ) : view === 'prs' ? (
            <div className="repo-scroll">
              <PrScreen />
            </div>
          ) : view === 'repos' ? (
            <div className="repo-scroll">
              {repoRoute.page === 'register' ? (
                <RegisterRepoForm />
              ) : repoRoute.page === 'repo' ? (
                <RepoPage key={repoRoute.id} id={repoRoute.id} />
              ) : (
                <RepoListPage />
              )}
            </div>
          ) : session && poppedOut.includes(session.id) ? (
            <PoppedOutPlaceholder session={session} />
          ) : session ? (
            <SessionPane key={session.id} session={session} desktop header={(fontCtl) => <SessionHeader session={session} fontCtl={fontCtl} />} />
          ) : (
            <div className="empty big empty-state">
              {loaded ? (
                <>
                  <svg className="empty-ico" width="44" height="44" viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="3" y="4.5" width="18" height="15" rx="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
                    <path d="m7 9.5 3 2.5-3 2.5M12.5 15h4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <p className="empty-title">{selectedId ? 'セッションが見つかりません' : 'セッションを選んでください'}</p>
                  <p className="empty-desc">左の一覧から開くか、「+ 新規セッション」で始められます。</p>
                  <button className="btn" onClick={() => setTopView('projects')}>
                    プロジェクト一覧へ
                  </button>
                </>
              ) : (
                '読み込み中…'
              )}
            </div>
          )}
        </main>
        {!wide && <aside className="rightpanel">{session && view === 'session' ? <RightPanel session={session} /> : null}</aside>}
      </div>
      <ApprovalDrawer />
    </div>
  );
}
