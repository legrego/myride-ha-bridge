# MyRide Bus Bridge

Live MyRide K-12 school bus tracking in Home Assistant. Each student linked to your
MyRide account becomes a device with the bus on the map, stops away, predicted
arrival and an "approaching" sensor.

## Setup

### 1. Install the MQTT broker

If you don't already use it, install and start the **Mosquitto broker** app. Then, in
**Settings → Devices & services**, add the **MQTT** integration that Home Assistant
discovers. The bridge finds the broker by itself, so it needs no MQTT settings.

### 2. Start the app

On the **Info** tab, turn on **Show in sidebar** and **Watchdog**, then select
**Start**.

### 3. Paste a refresh token

The bridge signs in to MyRide with a sign-in token (a *refresh token*) that you copy
from the MyRide website. Do this on a computer with Chrome, Edge or Firefox. A phone
won't work.

1. Open **School Bus** in the sidebar and go to the **Setup** tab. It opens
   **Paste a refresh token** and the snippet under **How do I get a refresh
   token?**. Select **Copy to clipboard**.
2. In a new tab, sign in at [myridek12.tylerapp.com](https://myridek12.tylerapp.com).
3. Press **F12** (on a Mac, **⌥⌘J** in Chrome or Edge, **⌥⌘K** in Firefox) and select
   the **Console** tab.
4. Paste the snippet and press **Enter**. If the browser says pasting isn't allowed,
   type `allow pasting`, press **Enter**, and paste again.
5. The snippet prints your refresh token and copies it to your clipboard. Go back to
   **School Bus**, paste it into the box and select **Save token**.
6. Close the MyRide tab rather than signing out. Signing out may end the session
   the token belongs to.

Within a few seconds the **Overview** tab says **Working**, and each student appears
as a device under **Settings → Devices & services → MQTT**. The
bus only reports its position during runs, so outside school hours the map pin stays
where the bus last parked.

The refresh token is a sign-in credential for your MyRide account, so don't share
it. The bridge saves it in its own storage, so it survives restarts and updates.

#### Why not my email and password?

Until December 2026 the bridge could sign in with your MyRide email and password.
Since 2026-12-19 MyRide no longer allows that kind of sign-in, for any district.
The **MyRide email** and **MyRide password** options are still on the
**Configuration** tab. When the token stops working, the bridge tries them once, in
case MyRide allows it again. If MyRide refuses, the **School Bus** page says MyRide
no longer accepts email and password sign-in. That isn't a problem with your
password, and restarting won't help: paste a new token.

## When the token expires

MyRide decides how long a refresh token lasts (Cognito's default is 30 days, but
that hasn't been confirmed for MyRide). The **Setup** tab shows when the current
sign-in session began, and when the token stops working the **Log** tab says how
long it lasted.

When it expires, the bridge keeps running and
`binary_sensor.myride_bridge_credentials` turns on. To fix it, copy a new token as
in step 3; the snippet is on the **School Bus** page's **Setup** tab, under **Paste
a refresh token**. The bridge starts streaming again within seconds, with no
restart.

## Options

None are needed for a normal setup: paste a refresh token on the **School Bus** page
instead.

| Option | Description |
|--------|-------------|
| MyRide email, MyRide password | Your MyRide login. MyRide stopped accepting it on 2026-12-19; the bridge tries it once when its token stops working, in case that changes |
| Tenant ID | Your district's MyRide ID. Read from your sign-in; set it only if the log says it couldn't find one |
| Refresh token | Another way to give the bridge a token; pasting it on the **School Bus** page is easier (the bridge reads this option at every start and doesn't save it). Once you submit a token on the status page, that one is used instead |
| District time zone | Used to tell the AM run from the PM run. Leave empty to use your Home Assistant time zone |
| Approach radius | Distance in meters at which "Approaching Stop" turns on (default 500) |
| Bus filter | Optional: track only this bus (for example `BUS 042`) |
| Log level | `debug`, `info`, `warn`, or `error` |

## Troubleshooting

- **The app won't start:** check that the Mosquitto broker app is running.
- **"Couldn't find your district's tenant ID":** set **Tenant ID** on the
  **Configuration** tab. Requests to `myridek12.tylerapi.com` in the browser's
  **Network** tab carry it in an `x-tenant-id` header.
- **No devices:** set up the **MQTT** integration (step 1).
- **Credentials show "Not accepted":** MyRide no longer accepts email and password
  sign-in, for any district. It isn't a problem with your password, and restarting
  won't help: paste a refresh token (step 3).
- **Credentials show "Rejected":** MyRide refused the email and password; the
  **Log** tab has its reason. Check them by signing in at
  [myridek12.tylerapp.com](https://myridek12.tylerapp.com), correct them on the
  **Configuration** tab and restart the app. If MyRide asks your account for an
  extra step (a code or a new password), use a refresh token instead (step 3).
- **Credentials show "Expired" or "Not set up":** see
  [When the token expires](#when-the-token-expires), or paste a token (step 3).
- **Moving from Docker or Portainer:** stop that container first, or two bridges
  publish to the same MQTT topics. Entity IDs stay the same.

Every log line on the **Log** tab carries a timestamp. More help, the full entity
list and automation examples are in the
[project README](https://github.com/legrego/myride-ha-bridge#readme).

## Status page

Select **Open Web UI**, or use **School Bus** in the sidebar. It has four tabs:

- **Overview**: whether the bridge works and, if not, which step is broken (MyRide
  sign-in, students and runs, position stream, MQTT broker, HA discovery). Select a
  step for its details and what to do about it.
- **Today**: every run of every student, with substitutes, stop times and live
  progress.
- **Events**: today on a timeline (runs, when the position stream was live or
  silent, frames received, reconnects and sign-ins), and a log of what the bridge
  did. **Download diagnostics** saves the page's data as a file to attach to a bug
  report. It holds your students' first names and today's runs, but no password or
  token.
- **Setup**: how the bridge signs in, the settings in effect, and the form for
  pasting a refresh token.

The page is served through Home Assistant's ingress, so it's behind your Home
Assistant login and isn't exposed on your network. With **Watchdog** on, the
Supervisor restarts the bridge if the page stops responding.

## Security

The app has no open ports. Its one extra permission is access to Home Assistant's API
(`homeassistant_api`). It uses that only for a read-only query that counts its own
entities for the status page. It runs with its own AppArmor profile. In this release
that profile is in *complain* mode: it logs what it would block without blocking
anything, so it can be checked against a full school day and then enforced in a
later release.

## Help and license

Questions and bug reports go to
[GitHub issues](https://github.com/legrego/myride-ha-bridge/issues). The project is
MIT-licensed. It isn't affiliated with Tyler Technologies.
