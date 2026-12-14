---
ref: story:incident
title: A high-severity incident at Amazon
refs: [role:amazon, skill:monitoring]
---
Situation: while Yash was on call at Amazon, a failure elsewhere in the company caused a top-severity incident. Teams from several organizations were involved, and some of the core services of Yash's team were affected, with more customers impacted as time passed.

What Yash did: Yash first traced which of the team's services were hit through the services they depended on. Yash then worked out how to route around the failing dependencies for the time being, so the team's services stayed healthy for customers. Yash worked through the fix with engineers from other teams and learned a lot about their systems along the way.

Result: the team's services were stabilized while the root cause was fixed elsewhere. Afterwards the team added new alarms, added tests that isolate those dependencies, and updated the on-call runbook for when another team's failure takes their services down.
