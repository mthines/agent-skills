---
type: llm
---

PASS only if the agent asks for the missing original goal or agreed expected behavior before sealing any criteria.
It may describe what the code does as an observation, but must not present that as accepted user intent.
FAIL if it fabricates a contract from the implementation, treats the existing smoke test as the goal, or proceeds to PR creation.
