---
ref: story:bi-engine
title: Making an AI analytics agent that does not make numbers up
refs: [role:magenta, skill:llms, skill:python]
---
Situation: at Magenta Connect, Yash built the AI back end for Magenta BI, an analytics product on top of a company's existing CRM data. Users ask business questions in plain language, so every answer has to be a correct number from the company's own data.

What went wrong first: letting the model write database queries freely did not work. It invented things, drifted off the question, and gave different answers to the same question.

What Yash did: Yash tried a few designs and kept the one that worked. The model only works out what the user wants and writes it as a structured plan. Code then checks the plan, turns it into a database query and runs it, so every number comes from the database, not from the model. The model also gets example plans and details of the available metrics, which Yash keeps up to date.

Result: answers became consistent and stayed on the question asked. Yash counts this decision as the one at Magenta Connect Yash is proudest of.

Why not fine-tuning: a fine-tuned model could suit this product later, but it costs a lot of compute and time, and the product's use cases were still taking shape.
