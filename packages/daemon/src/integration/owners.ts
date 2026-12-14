// 外部連携で起動したセッションの持ち主(どの連携トークンで起動したか)。
// DELETE /api/integration/sessions/:id で「自分が起動したセッションだけ」を消せるようにするための記録。
// CC Hub を再起動しても消せるように integration-sessions.json に残す
import fs from 'node:fs';
import path from 'node:path';

export class IntegrationOwners {
  private owners = new Map<string, string>(); // セッション id → トークン id
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'integration-sessions.json');
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { sessions?: Record<string, unknown> };
      for (const [sid, tid] of Object.entries(raw.sessions ?? {})) if (typeof tid === 'string') this.owners.set(sid, tid);
    } catch {
      /* まだ無い */
    }
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ sessions: Object.fromEntries(this.owners) }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  record(sessionId: string, tokenId: string): void {
    this.owners.set(sessionId, tokenId);
    this.save();
  }

  ownerOf(sessionId: string): string | undefined {
    return this.owners.get(sessionId);
  }

  forget(sessionId: string): void {
    if (this.owners.delete(sessionId)) this.save();
  }
}
