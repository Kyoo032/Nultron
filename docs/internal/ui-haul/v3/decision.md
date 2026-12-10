# Nultron UI overhaul — decision record (v3)

Date: 2026-12-08
Status: direction chosen; prototype approved by the owner ("oh wow, very good i like it")

## The decision

The app adopts **direction C — "Brand line"** as refined in v3: the brand blue and typography of
nultron-ai.xyz carried into the product, an expanded sidebar on wide screens, declutter behind
popovers, and motion kept as a first-class part of the product (thinking, prompting, mascot).

## Brand truth (verified from the live site, not assumed)

Source: `nultron-files/deploy/tencent/www/nultron/assets/css/landing.css`

| Token | Value |
| --- | --- |
| Typeface | **Plus Jakarta Sans** (400/500/600/700/750/800) |
| Mono | JetBrains Mono (timers, ids, filenames, code) |
| Brand blue | `#1559ff` (hover `#0f47e0`, text `#0a3bc4`) |
| Paper | `#fbfaf6` |
| Ink | `#0c1222` (secondary `#3b4357`, tertiary `#5f6677`) |
| Line | `#e8e5dc` |
| Status hues | sun `#ffb020`, coral `#ff6a4d`, mint `#13b385`, sky `#18b6e0` |

v1 of the phase-0 directions wrongly proposed Epilogue + JetBrains Mono. Epilogue is retired.
The landing's violet `#7b5cff` and pink `#ff4f9a` are **never** used in the app.

## What the owner asked for, in order

1. Direction C, not A or B.
2. Declutter: hide secondary things behind a button/popover; the main view fits one screen.
3. But not bare minimalism: "I strive for something useful and eye catching, easy to read."
4. Keep and improve the font, text visibility, thinking animation, prompt animation, mascot animation.
5. An expanded navbar for wide desktop apps, in addition to the collapsed one.
6. Design every surface: dashboard/studios, team creation, omnichannel, MCP, and the rest.

## What "done" means

- One system across every screen: one type scale, one spacing scale, one radius family, one button /
  input / card / tab recipe.
- Every screen works in light and dark, 1440 and 390, expanded and collapsed rail.
- Motion is deliberate: thinking steps cascade with a timer, the composer answers focus, the mascot
  reacts to what the app is doing; reduced-motion rests everything.
- Nothing under 13px; measured contrast ≥ 14:1 main text, ≥ 7:1 secondary, ≥ 4.5:1 tertiary.

## References

- Prototype (throwaway HTML, this repo): `docs/internal/ui-haul/v3/prototype/`
- Design system spec: `docs/internal/ui-haul/v3/design-system.md`
- Screen-by-screen spec and file mapping: `docs/internal/ui-haul/v3/screens.md`
- Implementation guide and agent kickoff prompts: `docs/internal/ui-haul/v3/implementation-guide.md`
- Live preview: https://claude.ai/artifact/BuwhzG8nXzdGzm2pPMmgPt
- Plan: `~/.claude/plans/moonlit-popping-pond-of-39f96a81-5dc1-4d3a-aede-13119457056b.md`
  (addendum of 2026-12-08)
