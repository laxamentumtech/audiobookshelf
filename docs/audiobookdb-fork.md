# AudiobookDB fork setup

This experimental fork adds an opt-in AudiobookDB integration to the Audiobookshelf 2.37.1 server. The fork image builds and serves the React client from a separate checkout. The server repository also contains the legacy Vue client, which this image does not serve.

**Back up your data and test on a copy before using this fork with an existing library.**

## Prerequisites

- Docker with BuildKit enabled and network access for the image build.
- Git checkouts of the [server fork](https://github.com/laxamentumtech/audiobookshelf) and [React client fork](https://github.com/laxamentumtech/audiobookshelf-client-react), both on `experimental/audiobookdb`.
- An AudiobookDB account API key. The server needs `AUDIOBOOKDB_API_KEY` for AudiobookDB features. An account key also raises the quota.
- Directories for configuration, metadata and your media. Replace every `/path/to/...` placeholder below with a path on your system.

Keep your API key out of commits, logs and public reports.

## Get the checkouts

```bash
git clone --branch experimental/audiobookdb \
  https://github.com/laxamentumtech/audiobookshelf.git /path/to/audiobookshelf
git clone --branch experimental/audiobookdb \
  https://github.com/laxamentumtech/audiobookshelf-client-react.git /path/to/audiobookshelf-client-react
```

## Build the combined image

From the server checkout, run the build script with the client checkout as its first argument:

```bash
cd /path/to/audiobookshelf
DOCKER_BUILDKIT=1 scripts/build-fork-image.sh \
  /path/to/audiobookshelf-client-react audiobookshelf-fork:local
```

The script builds `Dockerfile.react` with the client as a named build context. To run the equivalent Docker command instead, use:

```bash
cd /path/to/audiobookshelf
DOCKER_BUILDKIT=1 docker build -f Dockerfile.react \
  --build-context client=/path/to/audiobookshelf-client-react \
  -t audiobookshelf-fork:local .
```

## Run the container

Set the key in your shell, then pass it to the server container. Replace `your-key` with your account key.

```bash
export AUDIOBOOKDB_API_KEY='your-key'
docker run -d \
  -p 3333:3333 \
  -v /path/to/config:/config \
  -v /path/to/metadata:/metadata \
  -v /path/to/media:/media \
  -e AUDIOBOOKDB_API_KEY \
  audiobookshelf-fork:local
```

Add any other media volumes you need. Choose the container's media path, such as `/media`, when you configure a library.

The image listens on port 3333. Open `http://localhost:3333` on the machine running Docker, or use the base path configured in the server settings. The client follows the configured base path at runtime. Use `-p` to map a different host port if needed.

## Match your first books

1. Open a book library. Set its metadata provider to AudiobookDB, or choose AudiobookDB on a book's match screen.
2. Start with a manual match for one book. Review the selected recording and metadata before applying it.
3. Check the result. Then try Quick Match or Match All on selected books or the whole library.

Review both override settings before a batch Quick Match. In the React batch Quick Match dialog, both overrides default to on. Matching does not replace chapter timing. Chapter lookup is available separately in the chapter tools.

A durable match job saves progress as it runs. If the quota is reached, the task shows its resume time in UTC. You can cancel a paused task. Pending work resumes after a restart, though an abrupt stop can replay the book that was in progress.

## Check for metadata updates

The refresh controls appear for administrators when the server enables AudiobookDB refresh. To check a linked book, open its editor and save any pending changes. Select **Check for AudiobookDB updates** beside the AudiobookDB attribution. The same action is available in the selected-books menu and in a library's settings menu.

A check reports coverage and proposals without changing metadata. In durable mode, open a proposal in the **AudiobookDB update inbox**. Compare the local and proposed values, select fields, and choose **Fill empty**, **Replace selected** or **Keep local**. Applying an approved change is a separate step. Preview mode shows temporary, read-only results.

In durable mode, the library schedule settings also offer a report-only refresh schedule. Scheduled checks do not apply changes automatically.

## Limits

- AudiobookDB features require the server-side key. Available metadata depends on what the catalog provides.
- Large matching jobs can pause at the provider's quota limit. The task shows when the job can resume.
- The fork is experimental and is not an upstream Audiobookshelf release. Upstream [PR #5682](https://github.com/advplyr/audiobookshelf/pull/5682) covers book metadata search only.
- Review AudiobookDB's [storage and rights terms](https://audiobookdb.org/docs#storage-and-rights) before retaining provider data or backups.

## Upgrade

1. Back up your configuration, metadata and media. Test the upgrade on a copy first.
2. Update both checkouts on `experimental/audiobookdb`:

   ```bash
   git -C /path/to/audiobookshelf pull --ff-only
   git -C /path/to/audiobookshelf-client-react pull --ff-only
   ```

3. Rebuild the combined image using the command in [Build the combined image](#build-the-combined-image).
4. Stop the old container. Start the replacement with the same configuration, metadata and media mounts, and the server-side key.
5. Check the copied library and matching results before upgrading your main installation.

## Troubleshooting

### AudiobookDB requests fail

Make sure `AUDIOBOOKDB_API_KEY` is set in the server container and that the key is valid. A missing key can return `audiobookdb_key_required`. Recreate the container after changing its environment. Do not include the key in a report.

### A match job is paused

Check the task for its resume time. A job can pause when AudiobookDB returns a quota limit response. You can leave it to resume or cancel it from the task card.

### The React client or an expected control is missing

Confirm that both checkouts use `experimental/audiobookdb`. Rebuild the combined image with the React client checkout as the `client` build context. Refresh controls require an administrator account and server support. The item-level action also requires an AudiobookDB-linked book and is disabled while edits are unsaved.

### Report a problem

Open an issue on the [fork issue tracker](https://github.com/laxamentumtech/audiobookshelf/issues). Include the fork versions, steps to reproduce, expected behavior and actual behavior. Remove keys, private addresses, local paths and library details from logs and screenshots.

See the [roadmap](audiobookdb-roadmap.md) for the upstream PR order and v3 plan.
