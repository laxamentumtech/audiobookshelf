# AudiobookDB fork roadmap

This experimental fork combines the Audiobookshelf 2.38.0 server with the React client. It adds an opt-in AudiobookDB integration. The server repository still contains the legacy Vue client, but the fork image serves React from the client fork.

Back up your data and test on a copy. See the [setup guide](audiobookdb-fork.md) for build and matching instructions.

## What is in the fork

- Book search and matching, including Quick Match and Match All for selected books or a whole library.
- Chapter lookup.
- Durable identity storage for AudiobookDB releases, people and series.
- Author matching, series authority and series descriptions.
- An experimental metadata refresh interface that requires server support.
- AudiobookDB attribution and durable match jobs.

AudiobookDB is opt-in. The fork leaves Audnexus behavior unchanged.

## Status

| Work | Status |
| --- | --- |
| Fork integration on Audiobookshelf 2.38.0 | Experimental |
| Upstream book metadata search | Open in [PR #5682](https://github.com/advplyr/audiobookshelf/pull/5682) |
| Remaining upstream slices | Planned in the order below |
| Port to v3 | Planned when v3 is usable |

The React client includes a refresh review interface. Retention and provider-side revision support remain design work.

## Upstream PR order

Upstream maintainers asked for small, opt-in PRs and are focused on v3. The planned order is:

1. Book metadata search: open as [PR #5682](https://github.com/advplyr/audiobookshelf/pull/5682).
2. Quick Match and online matching.
3. Durable provider identities.
4. Author matching.
5. Series authority and descriptions.
6. Update checks and durable jobs.
7. UI and attribution.

Each slice is intended to stand on its own and remain opt-in. Each will land after the preceding slice. [PR #5682](https://github.com/advplyr/audiobookshelf/pull/5682) covers AudiobookDB book metadata search only.

## v3 plan

The fork tracks Audiobookshelf 2.38.0 for now. Work on the v2 fork does not wait for v3. We will port the integration when v3 is usable.

## Testing and help

Test with a copy of your data and a valid AudiobookDB API key. Try a manual match before a selected-book or library-wide match. Check author and series matching and chapter lookup. The update review interface is experimental and requires server support. The [setup guide](audiobookdb-fork.md) covers the build and first-run steps.

Please report problems on the [fork issue tracker](https://github.com/laxamentumtech/audiobookshelf/issues). Include the fork versions, steps to reproduce, what you expected and what happened. Remove API keys, private addresses, local paths and library details from reports and logs.

## Links

- [Fork README](../readme.md)
- [Setup guide](audiobookdb-fork.md)
- [Server fork and integration branch](https://github.com/laxamentumtech/audiobookshelf/tree/experimental/audiobookdb)
- [React client fork and integration branch](https://github.com/laxamentumtech/audiobookshelf-client-react/tree/experimental/audiobookdb)
- [Upstream PR #5682](https://github.com/advplyr/audiobookshelf/pull/5682)
