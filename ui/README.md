# Dashboard

The dashboard for browser sessions. It lists the sessions, starts and ends them, and shows the live browser, logs, replay and details of the selected one. The text is in English. Titles of open pages are shown as they are.

The same code runs in two places:

- **The session manager** (`manager/`) serves it at `/`. It asks for the API key when the server answers 401, and reaches each session through that session's own link.
- **A single steel-browser** serves it at `/ui`. There is no key, and the list holds its one browser and the past ones.

Pages from a browser container are shown in a sandboxed frame and never get `allow-same-origin`, because they could then read the API key. Chrome's DevTools can't start in such a frame, so it opens in its own tab.

## Development

Start the API on port 3000, then run:

```bash
npm run dev -w ui
```

The dev server proxies `/api` and `/ws` to `http://localhost:3000`, which can also be the session manager.

Build it for the session manager with `npm run build:manager -w ui`.

## Configuration

| Variable       | Default | Purpose                            |
| -------------- | ------- | ---------------------------------- |
| `VITE_API_URL` | `/api`  | Base URL for HTTP requests         |
| `VITE_WS_URL`  | `/ws`   | Base URL for WebSocket connections |

The combined Docker image builds with both set to an empty string, so the UI talks to the API on the same origin. The build for the session manager uses `.`, so it also works under a path.

## Dependencies

The UI ships React and nothing else at runtime. Styles are plain CSS. Dev tooling is Vite, the React plugin, and TypeScript, with exact versions pinned.

`src/styles/tokens.css` holds a snapshot of Steel's design tokens: colors, fonts, radii, and shadows. Components only reference these variables, so a visual refresh means editing this one file.

The fonts are Inter and Geist Mono, both under the SIL Open Font License. The font files and their licenses live in `src/fonts`.

## API types

The Zod schemas in `api/src/modules` are the source of the API. `api/openapi/schemas.json` is generated from them, and the types in `src/client` from that file. After a change to a schema, run this in the root folder and commit the result:

```bash
npm run generate
```

GitHub runs `npm run check:generated`, which fails when the committed files don't match the code.

The generator runs through `npx` at a pinned version, so it is not installed with the project. The script pins TypeScript for it too, because TypeScript 7 breaks the generator. `--prefix=/` makes npx install that TypeScript instead of reusing the project's copy, which the generator can't load. Prettier then formats the output.
