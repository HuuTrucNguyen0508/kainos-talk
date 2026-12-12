export type Destination =
  | { kind: 'service'; service: string }
  | { kind: 'text'; service: 'inbox'; key: string }
  | { kind: 'calls'; service: 'inbox' };

export interface HeldGroup {
  readonly id: number;
  readonly to: Destination;
  readonly count: number;
}

// One row per destination, most recent first. No notification bodies, codes or contact names.
export class CatchUp {
  private rows: HeldGroup[] = [];
  private sequence = 0;

  get groups(): readonly HeldGroup[] {
    return this.rows;
  }

  get total(): number {
    return this.rows.reduce((sum, row) => sum + row.count, 0);
  }

  hold(to: Destination): void {
    const previous = this.rows.find(({ to: other }) =>
      other.service === to.service && other.kind === to.kind &&
      (to.kind !== 'text' || (other.kind === 'text' && other.key === to.key)));
    if (previous) this.dismiss(previous.id);
    this.rows.unshift({ id: ++this.sequence, to, count: (previous?.count ?? 0) + 1 });
    if (this.rows.length > 100) this.rows.pop();
  }

  dismiss(id: number): void {
    this.rows = this.rows.filter((row) => row.id !== id);
  }

  clear(service?: string): void {
    this.rows = service ? this.rows.filter((row) => row.to.service !== service) : [];
  }
}
