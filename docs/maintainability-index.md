# When the maintainability gate fails, comments may be the cause

`scripts/backend/complexity.sh` runs `radon mi` and fails on any module ranked
C, which is an index of 9 or less. The usual instinct is to explain the module
better. On a heavily commented file that makes the score **worse**.

## Why

Radon's index is built from four measures: Halstead volume, cyclomatic
complexity, logical lines, and comment density. The first three lower the score
as the module grows. Comment density does not move it in one direction:

```text
density = (comment lines + multi-line docstring lines) / source lines, in percent
bonus   = 50 * sin(sqrt(2.46 * radians(density)))
```

The sine peaks at a density of about **57%** and falls after it. Below the peak
a comment raises the index. Above it, every comment lowers it, and nothing in
radon's output says so.

| Density | Bonus (raw points) |
| ------- | ------------------ |
| 25%     | 43.0               |
| 57%     | 50.0               |
| 100%    | 43.8               |
| 150%    | 28.4               |

A raw point is worth about 0.58 on the 0-100 scale the gate reads.

This was measured, not guessed. In adepthood#3511, `creek_vault_client.py` stood
at 9.69. About 60 lines of prose and nine logical lines of code took it to 8.61,
and three-quarters of that drop came from the prose.

## What to do

1. **Split the module.** Logical lines, volume and complexity are what the
   index punishes, and a module that is far past the peak is nearly always too
   large as well. #3513 split `creek_vault_client.py` for this reason.
2. **Move the reasoning to the test that pins the behaviour.** A test can carry
   the argument for a rule next to the proof of it.
3. **Leave the gate alone.** Do not lower the floor, and do not delete a comment
   someone needs in order to buy a fraction of a point.

To see where a module stands:

```bash
cd backend
radon mi -s src/services/creek_vault_client.py   # the index
radon raw src/services/creek_vault_client.py     # comments, multi and SLOC
```
