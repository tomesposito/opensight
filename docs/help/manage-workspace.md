---
{
  "title": "How do I manage my workspace’s users and invitations?",
  "summary": "Invite someone by email, choose their role, revoke a pending invitation or check an existing member’s access.",
  "audience": "Administrators",
  "mode": "Hosted",
  "prerequisites": "Sign in as an administrator of the workspace you want to manage. You’ll need the email address of anyone you invite.",
  "keywords": "manage a workspace admin add invite users members email single-use link pending invitations revoke cancel change role save author reader AI remove member",
  "revision": "v1",
  "related": [
    "sign-in",
    "first-login",
    "shared-dashboard"
  ],
  "visibility": "public",
  "recovery": "Can’t see **Users and invitations** under **Admin**? Only administrators see it. Ask your workspace administrator for help."
}
---

## Find the Admin section
If **Admin** is hidden, select **More** in the left navigation.

## Open Users and invitations
Under **Admin**, select **Users and invitations**. The invitation form appears above the **Users** list.

## Enter the email address
In **Email address**, enter an address the person can check. They can [sign in with an existing account](/help/sign-in/) even if they usually use a different address.

## Enter the display name
Enter the person’s **Display name**. It appears in the **Name** column under **Users**.

## Choose a role
Under **Role**, choose **Reader** to view published dashboards, **Author** to build analyses or **Administrator** to configure the system and invite users. **Reader AI**, **Author AI** and **Administrator** can use AI.
![The invitation form shows Sam Lee with Author selected above the Users list.](users.png)

## Create the invitation
Select **Create invitation**. OpenSight sends an invitation email and lists the person under **Pending invitations**. The invitation expires after 7 days.
![The single-use link is masked above Sam Lee’s pending invitation, expiry date and Revoke button.](invited.png)

## Share the link privately
The **Single-use invitation link** appears when you create the invitation. Share it only with the person you invited. To confirm a new address for an existing account, they need the link in the email OpenSight sent them.

## Revoke an invitation if needed
If you entered the wrong address or chose the wrong role, select **Revoke** next to that email address under **Pending invitations**. The link stops working.

## Check a member’s role
Find the member under **Users**. In a hosted workspace, the **Role** column is read-only. Your operator or support team can help with role changes.

## Change a role on a self-hosted server
If your **Users** list has editable rows, choose the new **Role** in the member’s row.

## Save the new role
In that row, select the **Save** button that includes the user’s ID. You’ll see **User updated.**

## Request member removal
Ask your operator or support team to remove a member from a hosted workspace. Workspace administrators can’t remove members in the app because the operator must first transfer or stop the member’s refresh, report and alert schedules.
