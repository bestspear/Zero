# Contributing to Zero

English and Chinese reports are welcome. For potential security or privacy issues, see [SECURITY.md](SECURITY.md) before posting.

## Local setup

Use Node.js 24 to match CI. From the project root, install the locked dependencies and start the desktop app.

```sh
npm ci
npm run electron:dev
```

Use a disposable project for manual checks that run commands or change files. The automated desktop tests launch Electron with a temporary profile and workspace.

Read the [architecture guide](docs/architecture.md) for module boundaries and how to add tools or desktop APIs.

## Pick a check

| Command | Coverage |
| --- | --- |
| `npm run test:contracts` | Module boundaries, IPC pairings, serialized tool schemas and context behavior |
| `npm run test:unit` | Main-process types and Node tests, including session and compaction behavior |
| `npm run build` | Renderer types and production bundles for the UI, main process and preload |
| `npm run test:desktop` | Production build and Electron flows with local test servers. Requires a graphical desktop. |
| `npm test` | Unit and desktop checks together |

CI runs the unit checks and build on Linux, then the desktop suite on macOS. None of these checks need model credentials. The optional `npm run test:relay:all` sends real requests and may incur charges. See the [test guide](tests/README.md) for the required local service and individual suites.

## Make a focused change

- Describe the user-visible problem and add a regression case. Use synthetic data and a local provider fixture for model responses.
- For UI changes, check both languages, light and dark themes, and the minimum 960 × 640 window. Include a redacted screenshot when useful.
- For refactors, preserve existing conversations and model inputs. Check that the pinned context, compression threshold and summary behavior remain unchanged.
- In the pull request, list the commands you ran, the results and any gaps. Exclude personal workspace files, API keys, chat exports and generated builds.
