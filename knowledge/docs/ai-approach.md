---
ref: doc:ai-approach
title: How Yash builds with LLMs
refs: [skill:llms, skill:rag, story:bi-engine, project:assistant]
---
### Retrieval, fine-tuning or neither
Yash uses retrieval to give a model fresh, relevant context: current data, worked examples or a knowledge base. Retrieval does not have to mean vector search; sometimes the right context is simply placed in the prompt. Yash would fine-tune a model to lock in a fixed input and output format for a repeated task, once the use case is settled and the compute cost is worth it. When an answer must be exact, as with numbers, Yash keeps the decision in code and lets the model only read the user's intent.

### Evaluating an LLM feature
Yash's rule of thumb:
- Write down what good and bad answers look like before testing.
- Test on real user inputs, including tricky and adversarial ones.
- Use code checks for clear rules and a model judge for fuzzy quality, and check the judge against human grading.
- Read the failures, since scores hide patterns.
- Run each test several times, because outputs vary.
- Compare against a baseline, and test the whole system, including speed and cost.
- Roll out gradually, add each new failure to the tests, and add more human review and fallbacks as the stakes rise.

### What is hard about LLMs in production
From Yash's experience: outputs are unpredictable, with invented facts, broken formats and changes when a prompt or model changes. Open-ended text is hard to test. Answers are slow and token costs grow at scale, which calls for caching and routing simple work to smaller models. Feeding in a company's data needs clean context and strict permissions. Prompt injection can push a model to ignore its rules or leak data.
