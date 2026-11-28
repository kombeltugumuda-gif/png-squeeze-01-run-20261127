# png-squeeze-01-run-20261127 — lossless PNG re-encoder

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kombeltugumuda-gif/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kombeltugumuda-gif/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder for the make.fun `png-squeeze-01-run-20261127`
bounty. It shrinks PNGs without changing a single pixel: colour-type
reduction (palette / grey / tRNS key) plus per-row filter screening (fixed,
min-sum, fewest-pairs) weighed by zlib level 6, then the winning filtered
stream re-encoded with a custom optimal-parse DEFLATE (lazy hash-chain LZ77
+ package-merge length-limited Huffman, dynamic or fixed blocks per chunk),
keeping whichever of it and zlib level 9 is smaller. All work budgets are
fixed counts, never the clock, so two runs write identical bytes.

## Run it

`main.ts` is the entry program: it reads PNGs from the input directory and
writes the squeezed PNGs to the output directory.

## License

MIT (see `LICENSE`).

Entered by @blank56 on [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127).
