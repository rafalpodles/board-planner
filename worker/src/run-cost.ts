/** What a run's model calls said they cost. */
export interface RunCost {
  readonly usd: number;
  /** False once any call ended without saying, which makes `usd` the least the run can have cost. */
  readonly reported: boolean;
  /** One finished call; undefined for a call that named no price. */
  add(usd: number | undefined): void;
}

export function createRunCost(): RunCost {
  let usd = 0;
  let reported = true;
  return {
    get usd() {
      return usd;
    },
    get reported() {
      return reported;
    },
    add(amount) {
      if (amount === undefined) reported = false;
      else usd += amount;
    },
  };
}
