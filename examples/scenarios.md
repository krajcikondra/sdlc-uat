# Acme Tasks - acceptance scenarios

Target: http://127.0.0.1:4791/ (start it with `node bin/uat.mjs demo`)

Scenarios can be written in any form: numbered steps, Given/When/Then, or plain sentences,
in English or another language. Claude turns them into steps with expected results.

## S1 Sign in with a valid account
1. Open the app. The sign-in form is shown.
2. Enter email demo@example.com and password demo1234 and click Sign in.
   Expected: the "My tasks" page opens with the two seeded tasks.

## S2 Wrong password is rejected
1. Open the app and sign in as demo@example.com with password wrong-password.
   Expected: the error "Invalid email or password" is shown and the user stays on the sign-in page.

## S3 Add a task
Given I am signed in as demo@example.com / demo1234
When I type "Prepare the demo" into the new task field and click Add
Then "Prepare the demo" appears in the task list
And the counter says "3 open tasks"

## S4 Completing a task lowers the open counter
1. Sign in as demo@example.com / demo1234.
2. Tick the task "Write the release notes".
   Expected: the task is crossed out.
3. Check the counter. Expected: it says "1 open task".

## S5 Switch the language to Czech
1. Sign in as demo@example.com / demo1234 and open Settings.
2. Choose Čeština and save. Expected: the message "Nastavení uloženo" is shown and the menu is in Czech.
