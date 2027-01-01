# homebridge-tsvesync

homebridge-tsvesync is a Homebridge plugin that brings VeSync devices into Apple HomeKit. It supports Levoit air purifiers, humidifiers, dehumidifiers, fans and thermostats, and Etekcity and other VeSync outlets, wall switches and bulbs.

The plugin talks to your devices through the VeSync cloud, so it needs an internet connection and a VeSync account.

> **This is a beta of version 2.** To try it, run `npm install -g homebridge-tsvesync@beta`, or choose the beta in the Homebridge UI under **Manage Version** in the plugin's menu. A plain install still gives you version 1.

If you are coming from version 1, read [Upgrading from 1.x](#upgrading-from-1x) first.

- [Installation](#installation)
- [Configuration](#configuration)
- [Two-factor authentication](#two-factor-authentication)
- [Optional controls](#optional-controls)
- [Supported devices](#supported-devices)
- [Upgrading from 1.x](#upgrading-from-1x)
- [Removing devices](#removing-devices)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Installation

You need Homebridge 1.8.0 or later (2.x is supported) running on Node.js 22 (22.12 or later), 24 or 26. If you don't have Homebridge yet, see [homebridge.io](https://homebridge.io).

1. In the Homebridge UI, open **Plugins**, search for `homebridge-tsvesync` and install it. From a terminal, run `npm install -g homebridge-tsvesync`.
2. Open the plugin settings and enter your VeSync email and password. If your account was created outside the United States, also choose your country.
3. Save and restart Homebridge.
4. If your account uses two-factor authentication, follow [Two-factor authentication](#two-factor-authentication).

The plugin finds the devices on your account and adds them to HomeKit. Devices you add in the VeSync app later appear on the next update.

## Configuration

You can set everything in the Homebridge UI or in `config.json`. A minimal configuration looks like this:

```json
{
  "platforms": [
    {
      "platform": "TSVESyncPlatform",
      "name": "TSVESync",
      "username": "you@example.com",
      "password": "your-vesync-password",
      "countryCode": "US"
    }
  ]
}
```

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| `platform` | required | Must be `TSVESyncPlatform`. |
| `name` | `TSVESync` | Name shown in the Homebridge log. |
| `username` | required | VeSync account email. |
| `password` | required | VeSync account password. |
| `usernameFile`, `passwordFile` | none | Absolute paths to files holding the credentials. See [Credential files](#credential-files). |
| `countryCode` | `US` | Two-letter code of the country your VeSync account belongs to, such as `DE` or `AU`. See [Regions and country codes](#regions-and-country-codes). |
| `updateInterval` | `120` | Seconds between status updates, from 120 to 3600. |
| `debug` | `false` | Write detailed logs, including API calls with secrets removed, to the Homebridge log. |
| `extras` | per device | Turn [optional controls](#optional-controls) on or off. |
| `exclude` | none | Keep devices out of HomeKit. See [Excluding devices](#excluding-devices). |
| `separateAirQuality` | `true` | Show a purifier's air quality sensor as its own accessory. Set to `false` to put it on the purifier accessory. |
| `legacyHumidifierModes` | `false` | Swap the meaning of HomeKit's two humidifier modes, so that HomeKit Auto selects the humidifier's automatic mode. See [Humidifier modes](#humidifier-modes). |
| `removeMissingAfterDays` | `0` | Remove accessories whose device has been missing from your account for this many days, up to 3650. `0` keeps them. See [Removing devices](#removing-devices). |
| `quotaManagement` | see below | Daily request budget. See [Request quota](#request-quota). |
| `apiUrl` | none | Custom base URL, starting with `http://` or `https://`, that replaces VeSync's servers for all requests. Intended for testing; leave it unset. |

Numbers outside the allowed range are moved to the nearest limit, and invalid values are ignored. The Homebridge log says when that happens.

Changes made in the VeSync app or on the device itself show up in HomeKit at the next update, which on most purifiers and humidifiers can be about three minutes later. Changes made in HomeKit show up immediately.

### Credential files

`usernameFile` and `passwordFile` read credentials from files when Homebridge starts, which suits Docker or systemd secrets.

- The path must be absolute, and the user Homebridge runs as must be able to read the file.
- A file takes precedence over the matching inline setting, so you can leave `username` or `password` out.
- One trailing line break is removed.
- If a file can't be read, the plugin stops. It does not fall back to the inline value.

Keep these files outside the plugin's installation directory and readable only by the Homebridge user.

### Excluding devices

`exclude` keeps devices out of HomeKit. A device is excluded if it matches any rule. Excluded devices are not polled, and their existing accessories are removed.

```json
"exclude": {
  "type": ["outlet"],
  "model": ["LV600S", "LAP-V201S"],
  "name": ["Living Room Light"],
  "namePattern": ["^Bedroom"],
  "id": ["your-device-cid"]
}
```

| Rule | Matches |
| --- | --- |
| `type` | Every device of a type: `purifier`, `humidifier`, `dehumidifier`, `fan`, `outlet`, `switch`, `bulb` or `thermostat`. |
| `model` | All or part of a product name or model code, ignoring case, spaces and punctuation. A product name such as `LV600S` or `Vital 200S` covers every variant of that product. A model code such as `LUH-A602S` is compared only with each device's own code. |
| `name` | The exact device name from the VeSync app, including case. |
| `namePattern` | A case-sensitive JavaScript regular expression tested against the device name. It matches anywhere in the name unless you anchor it with `^` or `$`. |
| `id` | A device's `cid` or `uuid`. For one socket of a multi-socket plug, use `<cid>_<socket number>`, such as `abc123_2`. |

The Homebridge log shows each device's model code and `cid` when the device is first added. In the accessory's details in HomeKit, the model is the model code and the serial number is the `uuid` (or the `cid` if the device has none).

### Request quota

The plugin limits how many requests it sends to VeSync each day, to stay below VeSync's own limits.

| Setting | Default | Description |
| --- | --- | --- |
| `quotaManagement.enabled` | `true` | Pause background updates once the daily budget is used up. |
| `quotaManagement.bufferPercentage` | `95` | Share of the calculated budget to use, from 50 to 100. Lower values leave more room. |

The budget is 3,200 requests plus 1,500 for each device on the account that the underlying tsvesync library supports, multiplied by `bufferPercentage`. With two devices and the default 95%, that is 5,890 requests a day. Normal polling at the default interval stays well within it.

Every request counts. When the budget runs out, background updates pause until midnight (local time on the Homebridge host) and accessories keep their last state. Commands from HomeKit still go through. The count starts over when Homebridge restarts.

Turning the quota off leaves the other protections in place: the plugin still spaces out requests and backs off when VeSync reports a rate limit.

## Two-factor authentication

Homebridge can't ask you for a verification code, so accounts with two-factor authentication sign in once with a command. When a code is needed, the plugin prints that command in the Homebridge log and waits.

1. Save your VeSync email and password in the plugin settings and restart Homebridge.
2. Open the terminal in the Homebridge UI, or a shell on the machine running Homebridge. On apt installations, run `sudo hb-shell` first.
3. Run the command shown in the log. It looks like this:

   ```bash
   homebridge-tsvesync login --storage /var/lib/homebridge
   ```

   `--storage` is the directory that holds Homebridge's `config.json`. If you leave it out, the command looks in `~/.homebridge`, `/var/lib/homebridge` and `/homebridge`, in that order. If the command isn't found, use the longer alternative printed in the log.
4. Choose a verification method if your account offers more than one, and enter the code. Email codes, authenticator apps and backup codes are supported. Type `r` to resend an email code or `s` to switch methods. If VeSync issues a replacement for a used backup code, the command prints it for you to save.

The command reads your credentials from `config.json`, so you never type the password on the command line. It marks this Homebridge installation as trusted with VeSync, which lets later logins skip verification, and saves the session to `tsvesync/session.json` in the storage directory. If the plugin is waiting for this, it picks up the session within about 15 seconds and no restart is needed. Otherwise, restart Homebridge to use the session.

The command needs write access to the storage directory, so run it in the Homebridge UI terminal or as the user Homebridge runs as. If you run it as root, it hands the session file to the owner of that directory.

If VeSync asks for verification again later, the plugin prints the command again and waits.

## Optional controls

Some controls are hidden by default to keep HomeKit uncluttered. Others are shown by default and can be hidden. Change them in the plugin settings or under `extras`:

```json
"extras": {
  "display": "on",
  "timer": "on",
  "nightlight": "off"
}
```

Each key applies to all devices. `"on"` shows the controls wherever a device supports them and `"off"` hides them. `"default"`, or leaving the key out, keeps the default for each kind of device.

| Key | Controls | On by default for |
| --- | --- | --- |
| `display` | Display on/off switch | Tower fan, dehumidifier |
| `timer` | Countdown timer switch | None |
| `nightlight` | Night light | Humidifiers |
| `energy` | Power, energy, voltage and current readings on outlets, and load sensing | None |
| `autoPreference` | Switches for air purifier auto preferences and OdorShield profiles | None |
| `warmMist` | Warm mist control on humidifiers | None |
| `modes` | Extra mode switches | Pet Mode on purifiers, fan modes, Ventilation Mode on dehumidifiers, Auto Mode on the Superior 6000S |
| `settings` | Other device settings, such as mute, buzzer, light detection, auto stop and auto dry | None |
| `sensors` | Temperature, humidity and CO2 sensors | Fans, humidifiers, and the separate air quality accessory |
| `resetFilter` | Button that resets the filter life counter | None |

The [device list](https://github.com/mickgiles/homebridge-tsvesync/blob/beta/docs/DEVICES.md) shows which of these each model has. Hiding a control removes it from HomeKit and from any scenes or automations that use it.

### Timer

Turning the Timer switch on starts a one-hour countdown. Turning it off cancels the countdown.

- Air purifiers only support a timer that turns them off.
- On other devices, the timer turns a running device off and a stopped device on.
- The 7A outlet (`wifi-switch-1.3`) only shows timers started from HomeKit since Homebridge last started.

Apps that support HomeKit's Set Duration and Remaining Duration characteristics, such as Eve, can choose a duration from 1 minute to 12 hours and show the time left. The plugin remembers the chosen duration.

## Supported devices

The [full device list](https://github.com/mickgiles/homebridge-tsvesync/blob/beta/docs/DEVICES.md) gives every supported model code and the controls each model gets. This section explains how each kind of device behaves.

These rules apply to most devices:

- When a scene changes several things on one device at once, the plugin combines them. Turning the device off takes priority. A slider at 0% turns the device off only when the scene asks for nothing else that needs it on.
- Choosing a mode, speed or brightness turns the device on if it is off.
- If the device rejects a command, HomeKit reports the failure and the log shows the reason. If a command is still running after 8.5 seconds, the plugin answers HomeKit and sends the actual result when the command finishes.
- Child lock appears as Lock Physical Controls in the accessory's settings.
- Filter life is reported through HomeKit's Filter Maintenance service, linked to the main control.

### Air purifiers

Supported models include the Core 200S, 300S, 400S and 600S, Vital 100S and 200S, Vital Pet and Vital Pet Pro, Everest Air, Eleva 300X and 500X, Sprout Air, LV-PUR131S and LV-RH131S.

- **Modes.** HomeKit offers Auto and Manual. The Core 200S has no auto mode and offers only Manual. On Vital Pet models, Auto resumes the last OdorShield profile, or Balanced if none is known.
- **Speed.** The slider has one step for each manual fan level. Sleep is the lowest step and Turbo the highest, on models that have them. For example, a Core 300S uses 25% for Sleep and 50%, 75% and 100% for its three levels. Moving the slider selects that step's mode. In a scene, Auto takes priority over the slider.
- **Pet Mode.** Vital 100S and 200S have a Pet Mode switch. HomeKit shows Pet Mode as Auto. Turning the switch off returns to Auto.
- **Filters.** The change-filter alert appears below 10%. Eleva models also report their carbon filter.
- **Delayed status.** On every model except the LV-PUR131S and LV-RH131S, VeSync can report old status for about three minutes after a change. The plugin keeps showing what you set during that time. Changes made on the purifier or in the VeSync app can take that long to appear.

Optional controls, depending on the model:

- `display`, `timer` and `resetFilter`. Some purifiers refuse display changes while off or in Sleep. The plugin ignores that refusal, so a scene that includes it still succeeds. The Vital 100S refuses display changes while Light Detection is on.
- `nightlight` on the Core 200S, with a dim setting at 50% brightness.
- `autoPreference` adds one switch per auto preference, such as Auto Quiet. Turning the active one off returns to Default. On Vital Pet models the switches select an OdorShield profile, and turning the active one off switches to Manual.
- `settings` adds Light Detection, Buzzer, Quiet Period and Auto Clean switches.

### Air quality

Purifiers with an air quality sensor get a second accessory with "Air Quality" added to the device name. It shows the device's air quality level, from Excellent to Inferior, plus PM2.5 and PM10 where the device measures them. The LV-PUR131S and LV-RH131S report only a level.

The Sprout Air also adds temperature, humidity and CO2 sensors to that accessory. CO2 counts as abnormal from 1,000 ppm.

To keep these readings on the purifier accessory, set `separateAirQuality` to `false`. In that layout the extra sensors are off unless you turn on `extras.sensors`. Switching layouts removes the old sensor from HomeKit, so automations that use it need to be set up again.

PM1, VOC and NO2 readings are not exposed separately. The air quality level reported by the device already reflects VOC and NO2.

### Humidifiers

Supported models include the Classic 200S and 300S, Dual 200S, LV600S, OasisMist 450S, 600S (LUH-O601S) and 1000S, Superior 6000S and Sprout.

#### Humidifier modes

HomeKit has two modes for a humidifier. The plugin maps them like this on every model:

| HomeKit mode | Value | Humidifier mode |
| --- | --- | --- |
| Humidify | 1 | The mode that follows your target humidity. This is Auto on most models and Humidity on the LV600S and Superior 6000S. |
| Auto | 0 | Manual. |

The Home app shows the target humidity slider only in Humidify, which is why the mapping looks reversed. Set `legacyHumidifierModes` to `true` to swap the two rows on all humidifiers.

- On the Classic 300S, Sleep also follows the target and shows as Humidify. On other models Sleep shows as HomeKit Auto.
- The Superior 6000S has its own Auto mode that picks a target itself. It shows as HomeKit Auto and has a separate Auto Mode switch.

#### Other humidifier controls

- **Target humidity.** The slider spans 0–100%, and the plugin limits your choice to what the model accepts: 40–80% on LV600S and OasisMist models and 30–80% on the others. Setting a target on its own, for example with Siri, switches to the mode that follows it.
- **Mist level.** The speed slider covers the model's mist levels: 1–2 on the Dual 200S and Sprout, and 1–9 on the others. Moving it switches to Manual, except on an LV600S in Humidity mode, which stays in that mode.
- **Status.** The tile shows Idle when the humidifier has paused at its target, is out of water, or is running a drying cycle. After you change the power, mode or target, the plugin estimates whether the humidifier is paused until VeSync reports it. The estimate allows for the range some models keep around the target: the Classic 300S and Dual 200S stop 5% above it and resume 5% below, and the LV600S resumes 5% below.
- **Water level.** Reads 0% when the tank is empty or removed, and 100% otherwise.
- **Night light.** Models with a night light get a dimmable light, with color on models that have a color light.
- **Delayed status.** As with purifiers, VeSync can report old status for about three minutes after a change, and the plugin keeps showing what you set.
- **Superior 6000S and Sprout.** These also have child lock, filter life and a temperature sensor.
- **Drying.** With automatic drying on, turning off a Superior 6000S or Sprout starts a drying cycle, shown as on and Idle. Turn it off again to stop drying, or choose a mode or mist level to resume humidifying.

Optional controls:

- `modes` adds a Sleep Mode switch. Turning a mode switch off returns to the mode that follows the target.
- `warmMist` adds a Warm Mist control with three levels on LV600S and OasisMist 450S and 600S models. It appears as a fan, because HomeKit has no warm mist control. Turning it on also turns the humidifier on and resumes the previous level, which the slider keeps showing while warm mist is off.
- `display` and `timer`.
- `settings` adds Auto Stop, which stops misting at the target, and Auto Dry, which dries the filters after the humidifier turns off. The LV600S always stops at its target and has no Auto Stop switch.

### Dehumidifiers

The LDH-H251S appears as a dehumidifier with power, current humidity and a target humidity from 35% to 70%. While on, the tile shows Dehumidifying when the compressor runs and Idle otherwise.

The Ventilation Mode switch runs the fan without dehumidifying. Turning it off returns to Auto. Child lock, a Display switch and filter life are included, with a change-filter alert at 10% or less. Fan level, tank status and temperature are not exposed.

### Fans

The LTF-F422S tower fan and the LPF-R432S pedestal fan have 12 speeds and a temperature sensor.

- Each mode has its own switch: Turbo, Auto and Sleep on the tower fan, and Turbo, Eco and Sleep on the pedestal fan. Turning off the active mode, or moving the speed slider, returns to Normal.
- While the fan is off, the slider keeps showing its speed. Turning the fan back on resumes its previous mode.
- On the tower fan, HomeKit's oscillation control turns oscillation on and off. The rotation direction control does the same, for automations created with older versions. The tower fan also has a Display switch and an optional Mute switch under `settings`.
- On the pedestal fan, HomeKit's oscillation control moves it horizontally and a Vertical Oscillation switch moves it vertically.
- Fans have no Timer switch. The tower fan rejects the timer commands known so far.

### Thermostats

The Levoit Aura thermostat (LTM-A401S) offers the Off, Heat, Cool and Auto modes your system supports, along with current temperature and humidity.

- Setpoints range from 32 to 99 °F in 1 °F steps, or 0 to 37 °C in 0.5 °C steps. Changing a setpoint starts a hold on the thermostat.
- In Auto you set separate heating and cooling temperatures. The plugin keeps the minimum gap the thermostat requires between them.
- Temperature changes sent while the thermostat is off are ignored.
- Emergency heat shows as Heat and Smart mode shows as Auto. Changing the temperature in Smart mode switches the thermostat to Auto.
- If your system has no Auto mode, HomeKit still offers Auto so that Siri can turn the thermostat on. Choosing it selects Heat or Cool.
- The display unit can only be changed on the thermostat.

`modes` adds Smart Mode and Eco Mode switches. `settings` adds Fan Always On and Fan Circulate switches; turning the active one off returns the fan to Auto.

### Outlets and plugs

Etekcity outlets, the ESO15-TB outdoor plug and a range of other VeSync smart plugs appear as HomeKit outlets. Each socket of the ESO15-TB is a separate accessory.

By default, HomeKit's "in use" status matches the power state. With `energy` turned on:

- Outlets that measure power report watts, total energy in kWh, voltage and, on some models, current. These use Eve-compatible characteristics, which the Eve app and similar apps display. The Apple Home app does not show them.
- Total energy is a running total kept by the plugin. It carries on when the outlet resets its own counter and survives restarts.
- A switched-on outlet counts as "in use" only while it draws more than 0.5 W.
- On the ESO15-TB, readings cover the whole plug and appear on the first socket. "In use" keeps matching the power state there.

The ESW10 has no energy readings. Depending on the model, `timer` adds a timer and `nightlight` adds the ESW15's night light.

### Wall switches

The ESWL01 and ESWL03 appear as on/off switches. The ESWD16 dimmer appears as a dimmable light. All three support the optional timer.

On the ESWD16, `settings` adds an Indicator Light switch and a Backlight control with on/off and color.

### Bulbs

| Model | Controls |
| --- | --- |
| ESL100 | Power, brightness |
| ESL100CW | Power, brightness, color temperature |
| ESL100MC | Power, brightness, color, fixed white |
| XYD0001 (Valceno) | Power, brightness, color, color temperature |

Color temperature runs from 2700 K to 6500 K. Dimming a color bulb keeps its color.

The ESL100MC has a single white that can't be adjusted. HomeKit offers it as one fixed color temperature. Setting saturation to 0 also selects it.

The ESL100 and ESL100CW support the optional timer.

### Unsupported devices

Air fryers are not exposed in HomeKit. The plugin skips them and any model it doesn't recognize, and notes this in the log. An unlisted regional variant of a supported model is accepted when its code matches up to the last dash, as in `LAP-C401S-*`.

## Upgrading from 1.x

Update the plugin and restart Homebridge. Your configuration, saved session and accessories carry over, and accessories keep their identity, so rooms and most scenes and automations continue to work. Check the following before or right after you upgrade. If you might return to version 1, also read [Going back to 1.x](#going-back-to-1x) first.

- **Requirements.** Version 2 needs Node.js 22.12 or later and Homebridge 1.8.0 or later.
- **Humidifier modes.** On every model except the Dual 200S, version 1 mapped HomeKit Auto to the humidifier's auto mode. Version 2 maps Humidify to that mode. Scenes and automations that set a humidifier mode will select the opposite one until you update them. To keep the old mapping, set `legacyHumidifierModes` to `true`. That setting applies to all humidifiers, including the Dual 200S, which already used the new mapping in 1.4.9 and later.
- **Superior 6000S.** The mode that follows your target is now Humidity mode. The unit's own Auto mode, which version 1 selected, is on a separate Auto Mode switch.
- **Exclusion rules.** `exclude.type` rules and product names in `exclude.model`, such as `LV600S`, had no effect in version 1. They work now and remove matching accessories. Some `exclude.model` rules that worked in version 1 now match more devices. `Core200S`, `Core300S`, `Core400S`, `Core600S`, `Classic300S` and `Dual200S`, and the beginning of one of them such as `Core`, now cover every model code of that product. For example, `Core300S` also excludes `LAP-C301S` purifiers. To exclude a single device, use [`exclude.id`](#excluding-devices). Review `exclude` before upgrading.
- **Update interval.** `updateInterval` now accepts 120 to 3600 seconds. Lower values from older configurations are raised to 120, the same minimum version 1 already enforced.
- **Removed settings.** `retry` and `quotaManagement.priorityMethods` are ignored and can be deleted. Commands are always sent, even when the quota is used up.
- **Filter readings.** On most purifiers, filter life and the change-filter alert moved from the purifier service to a linked Filter Maintenance service. Recreate any automations that used them.
- **LV-PUR131S.** Child lock and the PM2.5 reading are removed. There was no evidence that the child lock command used in version 1 worked, and the device reports only an air quality level. Sleep is now the lowest step of the speed slider, so the three fan levels moved to 50%, 75% and 100%.
- **Tower fan timer.** The Timer switch on the LTF-F422S is removed, because the fan rejects the timer commands version 1 sent.
- **Other air quality changes.** The PM10 reading on the Core 600S and Vital 100S and 200S is gone because those models don't measure it. The empty air quality accessory on LAP-C201S and LAP-C202S purifiers is removed.
- **Unlisted models.** Version 1 guessed a driver for unknown models from a short prefix such as `LAP` or `LUH`. Version 2 skips unknown models. An accessory created that way stays in HomeKit as No Response until you [remove it](#removing-devices).
- **Offline devices** now show No Response.
- **New default controls.** Humidifiers gain night light, child lock, filter and temperature controls where the model has them. You can hide night lights and sensors under `extras`.
- **Color temperature.** The range is now 154–370 mireds (6500–2700 K), down from 140–500. Scenes saved with a value outside that range need to be saved again.

### Going back to 1.x

Download a backup in the Homebridge UI before you upgrade. Restoring it brings back version 1 with your earlier configuration and accessories.

If you reinstall version 1 without a backup, it keeps your session and controls the devices it supports. Controls and accessories that only version 2 provides stay in HomeKit but stop working, and devices excluded by type or by product name reappear. To remove the controls that can be hidden:

1. Under `extras`, set `nightlight` to `"off"` and every control you turned on back to `"default"`.
2. If you have a Superior 6000S, also set `modes` and `sensors` to `"off"`. This hides its Auto Mode switch and temperature sensor. It also hides mode switches and sensors on your other devices, such as Pet Mode on Vital purifiers. Version 1 adds those back, but their automations may need to be set up again.
3. Restart Homebridge once, then install version 1.

A few additions can't be hidden, such as child lock and filter life on the Superior 6000S and the carbon filter on the Eleva 300X. Removing the affected accessory from the cache in the Homebridge UI clears them, along with its room assignment and automations.

## Removing devices

When a device disappears from your VeSync account, the plugin keeps its accessory and shows No Response. This protects your automations if the device is only missing for a while. The accessory recovers when the device comes back.

To remove one device for good:

1. Remove the device in the VeSync app.
2. Find this warning in the Homebridge log: `Accessory "Bedroom Fan" (cid abc123) is missing from the VeSync device list.` The same line gives the ID to use.
3. Add that ID to `exclude.id`:

   ```json
   "exclude": {
     "id": ["abc123"]
   }
   ```

4. Restart Homebridge.

Any other `exclude` rule also removes a missing device. You can drop the rule after the accessory is gone, as long as the device is no longer on your account.

To clean up automatically, set `removeMissingAfterDays`, for example to `30`. The countdown starts when the plugin first notices the device is missing with this setting on, and resets if the device returns.

## Troubleshooting

Start with the Homebridge log. For more detail, set `debug` to `true` and restart Homebridge. Passwords, tokens and your email address are removed from the logs. Device names and some device IDs are not, so look over a log before sharing it.

### Login problems

- **"VeSync rejected the username or password".** The plugin stops trying. Check that you can sign in to the VeSync app, correct the credentials in the plugin settings and restart Homebridge.
- **"VeSync did not accept the username as an email address".** Correct `username` and restart Homebridge.
- **"VeSync requires two-factor authentication".** Follow [Two-factor authentication](#two-factor-authentication).
- **"Could not read the session file".** The Homebridge user must be able to read `tsvesync/session.json` and its directory. Make the Homebridge user the owner of both.
- **"Could not log in to VeSync"** or **"Could not renew the VeSync session".** This is often a network or server problem. The plugin retries on its own, waiting longer each time, usually up to 15 minutes. If it continues for hours, check for a newer version of the plugin.
- **"Unable to read the VeSync credential file".** Check that the path is absolute and that the Homebridge user can read the file.

To test your credentials, run `homebridge-tsvesync login` as described under [Two-factor authentication](#two-factor-authentication). It works for accounts without two-factor authentication too, and prints the region VeSync assigned. Restart Homebridge afterwards if the plugin had stopped retrying.

The session is stored in `tsvesync/session.json` inside the Homebridge storage directory. Deleting that file and restarting Homebridge forces a fresh login.

### Account lockout

VeSync can lock an account or refuse further logins after too many attempts. The log then says "VeSync is refusing logins for this account for now", followed by the reason, such as "Account locked" or "Too many attempts".

The plugin waits an hour before trying again, and accessories show No Response in the meantime. To avoid causing a lockout, the plugin never retries a rejected password.

Leave the plugin to retry by itself. Restarting Homebridge or running the login command makes another attempt right away. Check that your credentials are correct, and look for other integrations that sign in to the same account with an old password.

### Regions and country codes

VeSync runs two regional servers. `countryCode` decides which one the plugin contacts first:

| Country code | First server contacted |
| --- | --- |
| `US`, `CA`, `MX`, `JP` | `smartapi.vesync.com` |
| Every other country, including `AU`, `NZ`, `SG`, `CN` and `KR` | `smartapi.vesync.eu` |

If your account belongs to the other region, VeSync says so during login and the plugin switches automatically.

If the log says "VeSync reported a region conflict for this account", the plugin stops retrying. Set `countryCode` to the country where you created your VeSync account and restart Homebridge. Use `GB` for the United Kingdom.

### Rate limits

- **"VeSync is limiting requests".** VeSync refused a request. The plugin blocks all requests, including commands, for one minute. The block doubles up to 15 minutes if the limit is hit again. Polling resumes after that, no sooner than one update interval later. If this happens often, raise `updateInterval` and check for other integrations using the same account.
- **"Daily VeSync request quota reached".** The plugin's own [request quota](#request-quota) is used up. Raise `updateInterval` or `quotaManagement.bufferPercentage`.

### Devices missing or not responding

- **"Skipping unsupported VeSync device".** The plugin doesn't know that model. Compare the code in the message with the [device list](https://github.com/mickgiles/homebridge-tsvesync/blob/beta/docs/DEVICES.md). To ask for support, open an [issue](https://github.com/mickgiles/homebridge-tsvesync/issues) with that code.
- **"Excluding ...".** An `exclude` rule matched the device.
- **No Response on one device.** VeSync reports the device offline, or three updates in a row failed ("Device stopped responding"). Check the device in the VeSync app. The plugin checks an offline device every fifth update, or sooner when VeSync's device list shows it back online.
- **No Response on every device.** The plugin isn't connected to VeSync. Look for a login or connection error in the log. Accessories also show No Response briefly after Homebridge starts.
- **"is missing from the VeSync device list".** See [Removing devices](#removing-devices).

### Controls that behave unexpectedly

- **A humidifier has no humidity slider.** Select Humidify. See [Humidifier modes](#humidifier-modes).
- **Status is slow to catch up.** VeSync can take about three minutes to report changes on most purifiers (see [Air purifiers](#air-purifiers)) and on humidifiers.
- **Energy readings or the timer duration setting are missing.** Look for them in an app such as Eve.
- **A control you expected isn't there.** Check [Optional controls](#optional-controls) and the entry for your model in the [device list](https://github.com/mickgiles/homebridge-tsvesync/blob/beta/docs/DEVICES.md).

## Development

```bash
git clone https://github.com/mickgiles/homebridge-tsvesync.git
cd homebridge-tsvesync
npm install
npm run build
```

| Command | Purpose |
| --- | --- |
| `npm run lint` | Check the code with ESLint. |
| `npm run typecheck` | Type-check the source and tests. |
| `npm test` | Run all tests. They run offline against a simulated VeSync cloud. |
| `npm run test:one -- purifier` | Run the test files whose path contains `purifier`. |
| `npm run test:smoke` | Start a real Homebridge with the plugin against a local fake server. |
| `npm run build && npm run docs:devices` | Regenerate `docs/DEVICES.md`. Add `-- --check` to verify it is current. |
| `npm run link:local` | Build a `tsvesync` checkout in `../tsvesync` and use it here. |
| `npm run sync:fixtures` | Rebuild the test fixtures from `../tsvesync`. |

Set `HOMEBRIDGE_ROOT` to the path of another `homebridge` package to run the tests against it. To try a local build with a global Homebridge installation, run `npm link` in this directory.

Device support belongs in [tsvesync](https://github.com/mickgiles/tsvesync/tree/beta). [AGENTS.md](https://github.com/mickgiles/homebridge-tsvesync/blob/beta/AGENTS.md) describes the layout and conventions of this repository.

## Contributing

Contributions are welcome. Please open an [issue](https://github.com/mickgiles/homebridge-tsvesync/issues) or submit a pull request.

## License

MIT

## Credits

This plugin uses the [tsvesync](https://github.com/mickgiles/tsvesync/tree/beta) library, which is based on [pyvesync](https://github.com/webdjoe/pyvesync).
