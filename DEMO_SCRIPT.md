# Live demo (about 5 minutes)

Start the service (`python -m aegis.api`) and open http://localhost:8000.

1. **The network (30 s).** Point at Connaught Place (the base) and the real roads. Say: these are
   real driving routes, not straight lines.
2. **One emergency (60 s).** Type *Fire at Cyber City, 80 people* in the box, press **Preview**
   to show what the engine understood, then **Simulate**. Point at the route race card: four
   searches, the shortest route wins.
3. **The U-turn (60 s).** Press **Demo**. When Fire Truck 1 is on the road to Cyber City, the road
   under it closes. It turns around, plans again, and takes another route. Explain: perceive,
   decide, act.
4. **Recovery (60 s).** An ambulance breaks down; the incident is handed to the next free ambulance.
5. **Topics (60 s).** Explain which handout topics each step covered, and which are not built yet.

If the map does not load, the connection is the problem, not the simulation: the page still works.

## Prompts to type in the box

Each of these has been checked against the parser on the Delhi–Gurugram network. Press
**Preview** first to show what the engine understood, then **Simulate**.

| Prompt | What it shows |
|---|---|
| `Fire at Cyber City, 80 people` | One incident, one truck, route explained |
| `Medical emergency at AIIMS with 120 people` | Hospital rule raises priority |
| `Accident at India Gate, 30 people at 1 hour` | A later incident (timed) |
| `Fire at IGI Airport T3, 200 people. At 1 hour the IGI Airport T3-Mahipalpur road closes.` | A scheduled closure on the route |
| `Fire in Connaught Place, 50 people. At 0.3 hours the Connaught Place-Dhaula Kuan road closes.` | A closure that forces a U-turn from the base |
| `Medical at Saket Max Hospital, 60 people. Fire at Cyber City, 90 people at 0.5 hours.` | Two incidents, priority and allocation |
| `Fire at MG Road Gurugram with 150 people and an accident at Nehru Place with 40 people` | Two incidents at the same time |
| `Medical emergency at Medanta Gurugram, 120 people, at 2 hours` | A long drive into Gurugram |
| `Fire near Gurgaon, 70 people` | "Gurgaon" is understood as Cyber City |
