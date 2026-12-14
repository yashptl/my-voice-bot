---
ref: story:field-app
title: Forms and maps for field sales teams
refs: [project:fieldops, role:magenta, skill:mongodb, skill:maps]
---
### Unclear requirements: the form engine
Each company using the field sales app wanted to track different things on an outlet visit, and the full list was not known up front. Yash's approach to unclear requirements is to ask users what they picture using in the end, work back from that, ship something solid early, and refine it with them. For the forms, Yash stored them in MongoDB, so admins can add custom fields and new field types for each company without a change to the database structure.

### Maps at scale
Yash built the Google Maps features: outlet maps, route planning and live salesperson tracking. The map had to stay fast while showing about 10,000 outlets at once for one company, along with each salesperson's route.
