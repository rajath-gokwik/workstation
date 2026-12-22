// The team and identity every test runs with (tests/setup.ts): the checkout team's manifest shape, fake personal ids.
import type { Me, Team } from '../../server/team.ts';

export const TEST_ME: Me = { name: 'Rajath', jiraAccountId: 'acc-me', slackUserId: 'U-ME' };

export const TEST_TEAM: Team = {
  "team": "checkout",
  "skills": {
    "oncall": "checkout-oncall",
    "dev": "checkout-dev"
  },
  "jira": {
    "site": "gokwik.atlassian.net",
    "project": "CHECKOUT",
    "issueTypes": [
      "Production Bug",
      "Service Request"
    ],
    "openStatuses": [
      "In Progress",
      "Need More Information/CNR",
      "New",
      "Reopened",
      "TO DO",
      "Blocked",
      "In Development",
      "QA to Dev",
      "Re-Open"
    ],
    "reopenStatuses": [
      "Re-Open",
      "Reopened"
    ],
    "closes": {
      "jira_comment_close_alert": {
        "path": [
          "Not an Issue"
        ],
        "status": "Not an Issue",
        "resolution": {
          "id": "10106",
          "name": "Leading Indicators"
        }
      },
      "jira_comment_close_third_party": {
        "path": [
          "Not an Issue"
        ],
        "status": "Not an Issue",
        "resolution": {
          "id": "10104",
          "name": "3rd Party Issue"
        }
      },
      "jira_comment_close_not_an_issue": {
        "path": [
          "Not an Issue"
        ],
        "status": "Not an Issue",
        "resolution": {
          "id": "10011",
          "name": "Not an Issue"
        }
      },
      "jira_comment_close_sr": {
        "path": [
          "TO DO",
          "QA to Dev",
          "In Development",
          "Complete"
        ],
        "status": "Done",
        "resolution": {
          "id": "10009",
          "name": "Information Added"
        }
      }
    }
  },
  "slack": {
    "workspace": "gokwik",
    "channels": {
      "health": {
        "id": "C04NYQ2GL4R",
        "name": "#health-channel",
        "short": "#health",
        "label": "Health",
        "ours": "ours only when it says Product/Platform checkout/shopify (checkout 1.0). custom_checkout, other products → false."
      },
      "fire": {
        "id": "C023MU6TD50",
        "name": "#fire-aka-merchant-care",
        "short": "#fire",
        "label": "FIRE",
        "ours": "ours when {me} ({me_slack}), the checkout oncall group (S06HWCDPPD5), or a checkout owner is tagged, or an @here\n  that smells like checkout 1.0 (checkout not opening, payment methods missing on GoKwik checkout, discounts/coupons wrong,\n  loyalty/coins missing, order not created or not synced to Shopify, CR/orders drop on GoKwik checkout, OTP/login in checkout).\n  Payment gateway/EMI/UPI, integration/theme/A-B, side-cart, RTO/COD rules, KwikPass popup, infra FYIs → false."
      }
    }
  },
  "github": {
    "org": "GoKwik"
  },
  "test": {
    "deployCommand": "/deploy",
    "recipe": "the checkout-dev skill's dev-env.md",
    "outcome": "a placed order"
  },
  "writing": {
    "reply": "The reply = what happened, impact with one number, current state, and the ask if any: 2–4 sentences, no tables or headings unless asked. Detail goes in evidence or a file.",
    "review": "a 1–3 sentence summary in the user's voice"
  }
};
