---
title: "Dokploy Webhooks for Deploys"
description: "Set up Dokploy deploy webhooks for GitHub, GitLab, Gitea, Bitbucket and Docker registries: webhook URLs, refresh tokens, the 25 MB limit and what gets ignored."
permalink: /webhooks/
---

# Dokploy deploy webhooks

A Dokploy webhook is an HTTPS address that your Git provider or container registry calls when something is pushed, so the service deploys without you clicking Deploy. [Dokploy Community Edition](https://dokploy-community.devino.ca/) has two kinds: a webhook URL that belongs to one application or Compose service and works with any provider, and provider-level endpoints that Dokploy uses for GitHub App and GitLab connections. This page covers both, the 25 MB payload limit, and the reasons a push is ignored.

## The webhook URL of a service

Open an application or Compose service and go to its **Deployments** tab. The **Webhook URL** line shows the address, hidden by default. Use the eye icon to show it, click it to copy, and use the refresh icon (Regenerate webhook token) to replace the token.

- Applications: `https://<your-dokploy-host>/api/deploy/<refreshToken>`
- Compose services: `https://<your-dokploy-host>/api/deploy/compose/<refreshToken>`

The token is the only credential in the address, so treat the whole URL as a secret. Regenerating the token invalidates the old URL, and every provider that still calls it gets `404`.

To use it, turn on **Autodeploy** for the service, then add the URL as a webhook in your provider for push events, with JSON as the content type where the provider asks. An application refuses every call while Autodeploy is off. A Compose service refuses calls that carry a Git provider header while Autodeploy is off. A plain `POST` without such a header, for example from a script or a CI step, skips the Autodeploy check, but only a Compose service whose source is Raw or GitHub Actions deploys from it. A Compose service with a Git source still compares the branch and the watch paths, so a request that names no branch is answered with `301` Branch Not Match, or Watch Paths Not Match when the service has watch paths.

## What each provider can send

Dokploy recognises the provider from the event header of the request.

| Provider or registry | What triggers a deploy |
| --- | --- |
| GitHub | A push to the service's branch, or a tag push when the trigger type is Tag. |
| GitLab | A push to the service's branch. |
| Gitea | A push to the service's branch. Pull request events from Gitea or Forgejo drive preview deployments for services that use the Gitea source. |
| Bitbucket | A push to the service's branch. Dokploy asks Bitbucket which files changed so watch paths can apply. |
| Docker Hub | An image push whose repository and tag match the application's Docker image. |
| GitHub Container Registry | A package event for the same image name and tag. |

For a service with a Git source, the pushed branch must equal the service's branch and, when the service has watch paths, a changed file must match one. A service with no watch paths deploys on every push to its branch while enforced remote builds are off. For a Docker image source, the image name and tag in the payload must match the configured image. A payload with no image information deploys the configured image.

## Why a push does not deploy

A webhook that is ignored still gets an answer, and the answer says why. Several of these use status `301` even though nothing redirects. Read the message in the provider's delivery log.

| Answer | Meaning |
| --- | --- |
| `404` Application Not Found, Compose Not Found | The token is wrong or was regenerated. |
| `400` Automatic deployments are disabled | Autodeploy is off for this service. |
| `301` Branch Not Match | The pushed branch is not the service's branch. |
| `301` Watch Paths Not Match | No changed file matches the watch paths. |
| `301` Trigger type is push or tag | A tag event reached a GitHub-source service whose trigger type is Push, or a push reached one whose trigger type is Tag. |
| `301` image name or tag does not match | The payload image differs from the Docker image of the service. |
| `200` Untagged image version, skipping deployment | GitHub sends one event per manifest, and untagged ones are skipped. |
| `200` Ping received | The provider's test delivery. Nothing deploys. |

A deploy that is accepted answers `200` and joins the [deploy queue](https://dokploy-community.devino.ca/deploy-queue/). If [enforced remote builds](https://dokploy-community.devino.ca/build-policy/) are on, a commit message with a `[skip deploy]`, `[deploy skip]` or `[no deploy]` marker is also ignored, and a burst of pushes can fold into one waiting deploy.

## The 25 MB payload limit

The three deploy routes accept request bodies up to 25 MB: the application URL, the Compose URL and the GitHub App endpoint. The GitLab endpoint does not set a limit of its own. A large push, for example one with many commits or changed files, used to be rejected with HTTP `413` by the default 1 MB limit of Dokploy up to v0.30.10. Official Dokploy raised it to the same 25 MB in v0.31.0, and this edition is based on v0.31.4, so both accept it today. The service page says so too: payloads up to 25 MB are accepted. The [FAQ](https://dokploy-community.devino.ca/faq/#why-does-my-dokploy-github-webhook-not-trigger-a-deploy-for-large-pushes) has the short version.

## GitHub App connections

When you connect a GitHub App under **Settings, Git**, Dokploy registers `https://<your-dokploy-host>/api/deploy/github` as the webhook, so you do not copy a service URL. The endpoint checks the signature in `x-hub-signature-256` against the webhook secret of the installation and answers `401` when it is missing or wrong. It accepts push and pull request events only, and answers anything else with `400`. It skips a commit whose message contains `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]`. It then deploys every application and Compose service with Autodeploy on that uses the same repository, owner and branch (or the pushed tag, for services whose trigger type is Tag).

## GitLab connections and author authorization

For a GitLab provider, open **Settings, Git** and edit the provider. It shows the webhook address, `https://<your-dokploy-host>/api/deploy/gitlab`, and a secret. In your GitLab project open **Settings, Webhooks**, paste the address, put the secret in the secret token field and enable **Push events** and **Merge requests events**. Add tag push events if you deploy on tags. Dokploy answers `401` unless the `x-gitlab-token` header matches the secret.

Merge request previews authorize the merge request **author**, not the person who triggered the event. The author needs at least the Developer role (access level 30) in the project. If not, no preview is built and Dokploy leaves a note on the merge request. A service can turn this check off with its **Require Collaborator Permissions** preview setting, which is on by default. Closing or merging a merge request removes its previews, even when the payload has no author.

## Common questions

**Why does GitHub show a successful delivery but nothing deployed?** The call reached Dokploy and was ignored. Open the delivery in GitHub and read the response message in the table above, most often a branch or watch path that does not match.

**Do webhooks need an API key?** No. The token in the address, or the signature or secret of a provider connection, is the credential. API keys are for the [REST API](https://dokploy-community.devino.ca/api/).

**Is the Deploy Hooks card a webhook?** No. The Deploy Hooks card of an application sets commands that run inside the container at key points of a deployment.

**Does Dokploy send webhooks out?** A notification of type Custom posts a JSON payload to an endpoint you set, with optional headers.

See also the [FAQ](https://dokploy-community.devino.ca/faq/), the [integrations guide](https://dokploy-community.devino.ca/integrations/), the [documentation index](https://dokploy-community.devino.ca/docs/) and the [home page](https://dokploy-community.devino.ca/).
