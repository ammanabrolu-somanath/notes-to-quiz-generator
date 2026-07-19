# Notes-to-Quiz Generator

This tool converts your class notes (text or PDF) into a set of at least 20 MCQs and short answer questions, with difficulty levels, topic tags, and an answer key.

## Features

- Upload notes as text or PDF
- Generates at least 20 questions (MCQ + short answer)
- Each question has a difficulty (Easy, Medium, Hard)
- Each question is tagged with a topic
- Provides a full answer key
- Beautiful dark purple UI

## Usage

1. Start the server:
   ```
   node server.js
   ```
2. Open your browser to http://localhost:3000
3. Paste your notes or upload a PDF
4. Select difficulty and generate questions
5. View questions, answer key, and topics

## Requirements

- Node.js
- OpenAI API key (add to `.env`)

## Customization

- Edit `index.html` for UI changes
- Edit `server.js` for backend logic

---

Made with ❤️ for learning.
