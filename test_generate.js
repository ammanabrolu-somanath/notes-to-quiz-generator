const text = `The First Fundamental Theorem:$$\frac{d}{dx} \int_{a}^{x} f(t) \\; dt = f(x)$$
The Second Fundamental Theorem:$$\int_{a}^{b} f(x) \\; dx = F(b) - F(a)$$
Derivatives measure the rate of change. Integration accumulates values.`;

async function run(diff, qType) {
  try {
    const res = await fetch("http://localhost:3000/generate-quiz", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, difficulty: diff, questionType: qType }),
    });
    const json = await res.json();
    console.log(
      "\n=== Difficulty:",
      diff.toUpperCase(),
      "| Type:",
      qType,
      "===",
    );
    if (json.quiz && json.quiz.length > 0) {
      json.quiz.forEach((q, i) => {
        console.log(`\nQ${i + 1}:`, q.question);
        console.log("Options:", q.options);
      });
    }
  } catch (e) {
    console.error("Request failed for", diff, qType, e);
  }
}

(async () => {
  await run("Easy", "numerical");
  await run("Easy", "theory");
  await run("Hard", "numerical");
})();
