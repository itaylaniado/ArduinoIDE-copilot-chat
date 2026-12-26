# TXP Copilot

An AI assistant for students of the TXP course, inside Arduino IDE 2.x. It knows what the course has covered so far, can search the [lesson summaries](https://txpclass.com), and can help write, compile and fix sketches.

Chat uses your own [Gemini API key](https://aistudio.google.com/apikey) from Google. Click **הוספת מפתח** (Add key) at the top of the chat and paste it. The key is kept in secure storage on your computer and sent only to Google.

- Google requires Gemini API users to be [18 or older](https://ai.google.dev/gemini-api/terms).
- Free keys have usage limits, and Google may use your chats and code to improve its products.
- A Google AI Pro or student plan is not an API key and cannot be connected.

## Saved chats

Each chat is saved in a `.txp` folder inside your sketch, and the last one opens again next time. Use **שיחה חדשה** (New chat) to start over and **שיחות קודמות** (History) to go back to an earlier one. If you share the sketch folder, the chats go with it; delete `.txp` first if you do not want that.

## Updates

TXP Copilot checks txpclass.com for a newer version when the IDE starts and every hour while it is open, and asks before installing it. If you choose "later", it asks again the next day.

## Usage statistics

If your teacher collects statistics, they are on by default. TXP Copilot tells you before it sends anything, and you can turn them off at any time with the 📊 button. The statistics show which topics are clear and which are hard, to improve the next lessons and future classes of the course. TXP Copilot sends only counts, such as on how many days you used it, what kind of help you asked for, which summaries you opened, which topics were looked up and which kinds of compile error came up, to a Google Sheet your teacher owns. It never sends your questions, answers, code, file names or key. There is no name, only a random number that changes every week, but in a small class your teacher may be able to guess who some numbers belong to.

Gemini picks the kind of help (for example "code editing") when it answers, and only that word is counted.

Use the 📊 button to see exactly what is sent, or to stop. Stopping also deletes this week's numbers.

## Recommended extensions

If your teacher recommends extensions for Arduino IDE, a 🧩 button appears next to the lesson summaries. Pick one to install it from txpclass.com.

## Without a key

Lesson summaries, compiling, uploading and the serial monitor work without a key.

## About this package

TXP Copilot is built from a modified version of Microsoft's open-source [Copilot Chat extension](https://github.com/microsoft/vscode-copilot-chat), used under the MIT license (see LICENSE.txt). Other components are listed in ThirdPartyNotices.txt.

It is an independent project. It is not made, endorsed or supported by GitHub, Microsoft, Google or Arduino.
