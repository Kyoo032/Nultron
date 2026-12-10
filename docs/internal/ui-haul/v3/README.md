# v3 handoff — direction C, full app

Read in this order:

1. `decision.md` — the choice, the brand truth, what the owner asked for.
2. `design-system.md` — tokens, type, colour, motion inventory, components, shell.
3. `screens.md` — every screen: structure, states, copy namespaces, files to replace.
4. `implementation-guide.md` — phases, per-PR acceptance, copy-paste kickoff prompts per agent.
5. `tokens.json` — machine-readable tokens extracted from `prototype/system.css`.
6. `prototype/` — the throwaway HTML prototype (visual reference only; never copy into app code).

Live preview: https://claude.ai/artifact/BuwhzG8nXzdGzm2pPMmgPt

The prototype is not app code and is excluded from the build. It lives here so a future agent can
open the exact screen and state the design decision refers to.
