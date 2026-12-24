# Usage statistics for TXP Copilot

Students who agree send weekly counts (topics, compile errors, ratings) to a Google Sheet you own. Until `stats.json` is on the site, nothing is collected and students are not asked.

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

TXP Copilot 1.2.0 or newer then asks each student once.

**If you change the script later**, use **Deploy > Manage deployments > Edit > New version**. A new deployment would get a different address.

## Reading the sheet

- **By week**: what happened each week, starting with what touched the most students. "3 of 9" means 3 of the 9 students who sent anything that week.
- **Whole course**: the same for the whole class, by course name (such as TXP2027), to compare lessons and classes.
- **Data**: what arrived. The other two sheets are rebuilt from it, so do not edit them.

"Lesson" is the lesson a topic or summary belongs to. For everything else it is the last lesson taught at that time. "Already taught: no" means students looked ahead.

Keep in mind:

- Only students who agreed are counted.
- Compile errors are counted only when compiling through TXP Copilot. Arduino IDE does not tell extensions about errors from its own Verify button.
- Topics are counted only when the assistant searched the lesson summaries.
- In a class this small you may sometimes be able to guess who a number belongs to. The students are told this. Please do not try to find out, and do not use the numbers for grading.

## Stopping

Delete `stats.json` from the site. TXP Copilot stops counting the next time it starts. To delete the data, delete the sheet.
