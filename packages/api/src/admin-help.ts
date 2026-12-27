// Server only. Never import these guides or captures into the browser catalog.
import { invitationForms } from './admin-help-images.js';

export function adminHelp(hosted: boolean) {
  const identity = hosted ? 'Email address' : 'Sign-in user ID';
  const members = {
    updated: hosted ? 'October 29, 2026' : null,
    title: 'How do I invite a workspace member?',
    intro: hosted
      ? 'Workspace administrators can invite someone by email. Check the workspace name in Account first.'
      : 'Namespace administrators can invite someone who already has a sign-in identity on this server.',
    steps: [
      hosted ? 'Enter the person’s Email address.' : 'Enter the Sign-in user ID supplied by your sign-in service.',
      'Fill in Display name.',
      'Choose a Role. Use Reader for viewing or Author for building analyses. Only select an AI role if the person needs AI access.',
      'Select Create invitation. Look for the person under Pending invitations.',
      hosted ? 'Ask the recipient to open their invitation email and set up their account.'
        : 'Send the Single-use invitation link privately to that person. They must use the matching identity to accept it.',
    ],
    image: invitationForms[hosted ? 'hosted' : 'selfHosted'],
    alt: 'The invitation form shows ' + identity + ', Display name, Role and Create invitation.',
    recovery: 'Wrong person or role? Choose Revoke next to the pending invitation before creating a replacement.',
  };
  if (!hosted) return [members];
  return [members, {
    updated: 'October 29, 2026',
    title: 'How do I give someone access to a dashboard?',
    intro: 'Workspace administrators can give an existing member viewing access to a published dashboard. Data permissions are separate.',
    steps: [
      'Open the published dashboard from Home.',
      'Expand Dashboard access above the title.',
      'Choose the intended member under Viewer.',
      'Select Grant dashboard access. Look for the confirmation that dataset permissions are unchanged.',
      'Ask the recipient to open the dashboard with their own account and check a known total.',
    ],
    image: invitationForms.sharing,
    alt: 'The expanded Dashboard access section shows the Viewer list beside Grant dashboard access.',
    recovery: 'If data is unavailable, ask the publisher to check the recipient’s access to the inputs for this version. Keep any row and column restrictions in place.',
  }];
}
