---
name: co-mathematician
description: Use when creating, continuing, reviewing, or completing a durable coding-agent-driven mathematical research project.
---

# Co-Mathematician

Import the folder containing this file as one Skill in EduWork. Check that
EduWork can run `co-math --help`. The CLI is available through the
[Co-Math installation instructions](https://github.com/VeryMath/co-mathematician#manual-installation).

- For a new project, run `co-math new "<name>"`. Use `--projects-home` if the
  user specifies a parent directory. Return the project path and have the
  user open it in EduWork before starting research.
- For an existing project, use `co-math list` if its location is unknown.
  Open the selected project and run `co-math resume --project .` from its root.

Read the project's `AGENTS.md` and `.agents/skills/co-mathematician/SKILL.md`.
Follow those instructions for goals, research work, review, and the working
paper. Keep the research files in that project.
