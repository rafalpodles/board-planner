# How the app runs for Trawler in CI

Trawler reads this file when it plans what to test for a pull request. It describes the app that `.github/trawler/start-app.sh` starts in the job; a change that needs something this setup lacks cannot be seen by anyone Trawler sends in.

## The setup
- A single self-hosted instance built from the pull request's commit with `docker compose`, on an empty database. There is no `ORGANISATION_DOMAIN`, so there are no organisations on subdomains, no plan (Free or Pro), no trial, no licence and no member limit.
- One account exists: the administrator "Trawler Demo". Both people Trawler plays (Maya and Daniel) sign in with that same account, so two roles are not two users. A pull request about sign-up, invitations or permissions makes Trawler go through the real flow instead.
- There are no projects or boards at the start ("0 projects"). Anything a person needs has to be created in the session first.
- Accounts are created by an administrator or by an invitation. There is no self sign-up page, and that is intended.

## What is switched off
- No mail server: an invitation is not mailed, the app shows its link to the person who sent it.
- No AI key on the server (`OPENROUTER_API_KEY` is empty): the PM agent, AI Assist and task generation cannot produce a result. Screens that say the key is missing are expected.
- No machine with Board Planner Worker is connected, and none can be: no run ever starts, and nothing a worker would do or report appears. A notice that a worker does not use something yet, or needs a newer version, shows only while such a machine is connected: nobody here can see one, even when the pull request says the screens say so.
- Every new board has its workers switched off, and what the app offers only on a board that workers run, such as Make It a Rule beside a comment, is missing until they are on. To try it, first put any repository address in the board's settings under Integrations, then turn on Let Workers Run Tasks for This Project under Workers.
- GitHub sync is off, and the PM scheduler and the digest tick once a day, so they never fire inside a job.

## Limits of the people Trawler sends in
- They cannot type into a password-type input except on the sign-in form, so a key or secret field cannot be filled in.
- They only use the browser; they cannot reach the database, the licence service or the command line.
- They have no AI client. Anything Board Planner renders inside a client that talks to the MCP server (MCP apps, tool views, the "assistant you use for work") cannot be opened; only the web app's own pages can.
