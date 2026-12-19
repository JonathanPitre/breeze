# The `prod` branch

`prod` is the upstream release that OpsNrunning production runs, plus the
commits that build emergency images for it (OpsNrunning ADR 0006). It holds two
kinds of commits on top of an upstream tag:

- the **workflow commit**, which adds this file and
  `.github/workflows/emergency-images.yml`
- **fix commits**, each a fix that production can't wait for upstream to release

## Ship an emergency image

1. Move `prod` to the release production runs, and keep the workflow commit
   and the fixes upstream hasn't released yet:

   ```bash
   git fetch upstream --tags
   git checkout prod
   git log --oneline <old tag>..prod   # the commits to keep
   git reset --hard <new tag>
   git cherry-pick <workflow commit> <fix commits>
   ```

   Skip this step when `prod` is already on the running release.
2. Add the fix as a commit on `prod`.
3. Push. Force-pushing `prod`, and only `prod`, is expected:

   ```bash
   git push --force-with-lease origin prod
   ```

4. The push builds all four images. To build fewer, run the workflow by hand:

   ```bash
   gh workflow run emergency-images.yml --ref prod -f services=api
   ```

5. The run's summary lists each image by digest with its command. In
   OpsNrunning, run it, for example:

   ```bash
   breeze-ops prod patch api ghcr.io/jonathanpitre/breeze-api@sha256:DIGEST
   ```

Images are tagged `<upstream tag>-emergency-<short sha>`, built for
`linux/amd64`, and signed keylessly with cosign. The workflow finds the upstream
tag in `prod`'s history, so it needs no change when `prod` moves.

The binaries image holds upstream's signed agent, viewer and helper files for
the release, on a rebuilt base image. A fix to those binaries needs upstream's
signing keys, so it can't ship as an emergency image.
