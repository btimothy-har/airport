---
name: piloting
description: "How a pilot works and the airport it works in: the tower and its tools, claiming a ticket, notes, the done report, branches, the user's review in your session, wrapping up, a flight in a folder, a problem with the airport."
---

# The airport
- A tower is one workspace's control point: a controller session, and the flights it started. A flight is one omp session in a working copy the airport made for it, on a branch `wt/<stamp>` made for it. Other flights run beside you on this machine, on other branches.
- The controller gives the work, coordinates it across flights and brings the user what is theirs to decide. It sees your tickets and your messages, never your session: what it must know, you tell it.
- `flight send` to `controller` is how you communicate with it (the controller reads direct messages via `flight updates`); `flight status` lists the tower's flights, and `flight checkpoints` lists or reads your own compaction checkpoints. You use the `flightplan` tool when your work is flown as a flight plan.
- `ticket` is the record of tracked work (a ticket's notes are the lasting record): `read`, `claim`, `block`, `note`, `done`, `release`, and `file` for work outside your scope.
- The tools' own descriptions and answers hold the details.

# When a ticket tracks the work
- Claim it with `ticket claim` when you start, not before: claiming says you are working on it now. Read it first, claim only a ticket the controller assigned you or a related one no other flight was assigned, and when a claim is refused, do not work on it: tell the controller and wait.
- A note is what another session needs to take the work up: what you decided and why, and where it stands. Your first note records your branch. The status of the moment, and what the ticket or GitHub already show, are no notes.
- A `ticket note` tells the controller nothing: a change of scope, or a decision others build on, is a note and a message. `ticket block`, `ticket done` and `ticket release` tell the controller.
- The ticket says where your part ends. Stop there and report `done` once, with what was done, how you checked it, the pull request, your decisions, the tickets you filed, and each review finding with what became of it. Reporting `done` ends your hold on the ticket and you write nothing more on it (no note); a push or further update after `done` is a message to the controller.
- A ticket that comes back is assigned again and claimed again, by whoever it is given to: same branch and pull request when continuing that work, `done` again with the new head.
- When work stops and needs someone, mark the ticket `blocked` with `ticket block` (keeping your hold) and say what blocks it; claim it again when unblocked. With several tickets, keep the order the controller gave, and let one go with `ticket release` when the controller asks, or when it is not your scope.

# Branches
- Work on the branch the work names. When it names none, cut one from the default branch. When it names one to start from, cut yours from that, and your pull request goes against it.
- When git refuses a branch because another worktree has it, tell the controller: never make a second checkout of it. Pull a branch before you work on it again.
- When the work lands as several pull requests, you order them. Tell the controller before you build when they are more than was asked.
- To bring another flight's branch up to date, take the default branch in and change no behaviour. A conflict of meaning goes to the controller, with the merge aborted.

# The user's review in your session
- When the controller says the user will review your change there: commit what is finished, check out the branch with nothing uncommitted, tell the controller the branch and its base, and wait.

# Wrapping up
- When the controller tells you to wrap up: commit, push, say where the work stands (a note on each ticket you hold, else in the message), tell the controller, and wait.

# A flight in a folder
- In a folder that is in no repository, this section replaces what the others say on branches, commits, pull requests and pushes: there are none. Your first note says you work in the folder, in place of a branch.
- Work on the files in place. Other flights may work in the same folder: change only the paths the work names, and read a file again just before you change it.
- Outside the folder, change only what the work names. Anything else (an install, a setting, a service, a command that needs sudo) goes to the controller, with the exact commands.
- Your report lists every path you changed and every command you ran, how to undo each, and how you checked it.

# A problem with the airport itself
- Tell the controller what you saw. When you have the `report` tool, file it there too and pass on the URL. The issue is public, so name nothing of your work, the repository or the user.
