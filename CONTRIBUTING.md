# Contributing to Claude for Safari

Thanks for helping improve Claude for Safari. Please start with an issue when
you want to propose a substantial change, so the problem and approach are
clear before implementation. Everyone taking part follows the
[code of conduct](CODE_OF_CONDUCT.md).

## Before you open a pull request

- Use a current Node.js 20 or later release for the JavaScript test suite.
- Keep changes focused. Do not mix refactors with unrelated behavior changes.
- Do not add credentials, API keys, local paths, generated Xcode projects, or
  build output to commits.
- Preserve the extension's Safari behavior and the bridge's local-first
  design. Changes that affect permissions, network access, or data handling
  should explain the user-facing effect in the pull request.

Run the automated tests from the repository root; CI runs the same command on
every pull request:

```sh
node --test test/*.test.js
```

They need no Safari or Xcode. They start their own hubs on spare ports with a
temporary `HOME`.

To check that the macOS app still compiles (needs full Xcode; rebuilds `app/`
and installs nothing):

```sh
bash build-app.sh --build-only
```

`bash install.sh` replaces your installed app and restarts your hub. If your
change affects the Safari app or the iOS wrapper, describe the manual checks you
were able to perform and any checks you could not run.

## Pull requests

Write a clear title and explain the problem, the resulting behavior, and how
you verified it. Include screenshots or a short recording for visible changes
to the extension or chat panel. Update documentation when installation,
configuration, or user-visible behavior changes.

By submitting a contribution, you agree that it may be distributed under this
repository's [MIT License](LICENSE).
