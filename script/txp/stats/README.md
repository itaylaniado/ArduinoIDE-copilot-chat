# Usage statistics for TXP Copilot

TXP Copilot sends weekly counts (active days, kinds of request, summaries, topics, compile errors, ratings) to a Google Sheet you own. This is on by default: students see a notice first, and can turn it off with 📊. Until `stats.json` is on the site, nothing is collected.

## Setup (once per class)

1. Create an empty [Google Sheet](https://sheets.new) and give it a name, for example "TXP 2027 statistics". Do not share it with students.
2. In the sheet, open **Extensions > Apps Script**. Delete what is there, paste all of [Code.gs](Code.gs), and save.
3. Click **Deploy > New deployment**, choose the type **Web app**, and set:
   - **Execute as:** Me
   - **Who has access:** Anyone (students do not sign in; the address can only add numbers, not read them)
4. Click **Deploy** and allow access. The script can use only this one sheet. Google may warn that the app is not verified, because you wrote it yourself.
5. Copy the **Web app URL**, which ends with `/exec`, and open it in a private browser window. It should show `{"ok":true,"app":"TXP Copilot statistics"}`.
6. Create a file named `stats.json` with that address, and upload it to `txpclass.com/copilot/`:

   ```json
   { "url": "https://script.google.com/macros/s/.../exec" }
   ```

TXP Copilot 1.2.4 or newer then starts counting within half an hour, or right away if you click 📊. Nothing is sent until the student has seen the notice in the chat, which appears once their Gemini key is set up. Versions 1.2.0 to 1.2.3 ask first instead.

Your own copy counts too. Click 📊 and turn it off there if you do not want your numbers in the sheet.

**If the script changes** (as in 1.3.0), replace all of it in Apps Script, save, and use **Deploy > Manage deployments > Edit > New version**. A new deployment would get a different address. Do this before you publish the new TXP Copilot: an old script refuses what it does not know. Copies keep refused numbers and try again for up to 5 weeks.

## Reading the sheet

- **Overview**: one line per week: how many students have TXP Copilot, how many used it, and the total of each kind of use.
- **By week**: what happened each week, starting with what touched the most students. "3 of 9" means 3 of the 9 students who sent anything that week.
- **Whole course**: the same for the whole class, by course name (such as TXP2027), to compare lessons and classes.
- **Data**: what arrived. The other two sheets are rebuilt from it, so do not edit them.

"Lesson" is the lesson a topic or summary belongs to. For everything else it is the last lesson taught at that time. "Already taught: no" means students looked ahead.

How things are counted:

- **Students with TXP Copilot** opened Arduino IDE that week with it installed. **Students who used it** also asked, compiled from the chat, opened a summary or rated an answer.
- **Kinds of request**: code editing, complete code, questions about their code, about the course, about advanced material, and not about code. Gemini picks the kind when it answers, so it is sometimes wrong. "Other" means it did not say. Commands such as `/fix` count here but not under Questions.
- **Summaries opened / read**: read means it was in view for at least a minute. Lessons that a student clicks inside the site itself are not noticed. No lesson number means the first page of the site.

Keep in mind:

- The random number of each student changes every week, so students cannot be counted across weeks. Someone with two computers counts as two.
- A student who never opens the TXP Copilot panel does not see the notice, so nothing is sent and they are not counted.

- Students who turned statistics off are not counted.
- Compile errors are counted only when compiling through TXP Copilot. Arduino IDE does not tell extensions about errors from its own Verify button.
- Topics are counted only when the assistant searched the lesson summaries.
- In a class this small you may sometimes be able to guess who a number belongs to. The students are told this. Please do not try to find out, and do not use the numbers for grading.

## Stopping

Delete `stats.json` from the site. TXP Copilot stops counting within half an hour. To delete the data, delete the sheet.
