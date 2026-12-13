# Grade record — fixer session 2026-12-13

Local grade with the official kit harness (`grade-local --driver process`;
docker is not installed on this machine, so the kit's process driver was
used — same replay, unisolated, no image digest recorded).

Baseline as shipped (2de6ef7, clip 0.05 SOL): net PnL -0.052189185 SOL,
68 counted round-trip mints, max drawdown 0.8558169%, compliant, fees
0.091983221 SOL over 76 round trips — fees and curve impact were eating
the bounce edge.

Tuning sweep in this session (each variant graded on the full dev
window): clip 0.03 SOL -> -0.031446308 SOL; 0.02 -> -0.027775601;
0.015 -> -0.025004027. Smaller clips pay proportionally less impact and
curve fee per round trip while the entry signal is unchanged. Shipped:
CLIP_LAMPORTS = 0.015 SOL, MIN_CLIP_LAMPORTS = 0.012 SOL (still above
the 0.01 SOL guardrail buy bar).

Final shipped grade (re-graded after commit, twice, byte-identical
action logs):
- Net PnL: -0.025004027 SOL (-25,004,027 lamports).
- Guardrail: 69 counted round-trip mints (bar: >= 20, buy >= 0.01 SOL).
- Max drawdown: 0.3212870% (bar: <= 50%).
- Round trips 78, fills 155, win rate 26.9%, fees 0.029149535 SOL.
- Honest note: still below hold-cash on the dev window; the clip cut
  halved the loss but did not flip the sign. The selective core-book
  sibling entry carries the strongest grade of the three.
