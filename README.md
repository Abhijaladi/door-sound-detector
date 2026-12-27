# Sound Detector

A web app for iPhone. It listens at the door for a knock or someone calling out, then
rings an alarm in your headphones.

## Open it

Open **https://abhijaladi.github.io/door-sound-detector/** in Safari on the iPhone.

## First time

1. Put your headphones on and the phone by the closed door.
2. Tap **Set up with 3 knocks** and have someone knock three times. The app learns how loud
   your door is, then asks for one more knock to prove the alarm rings.
3. Raise the alarm volume until it would wake you.

Outside the active hours knocks are ignored. **Test a knock now** works at any time.

## Every night

1. Plug the phone in and set **Settings > Display & Brightness > Auto-Lock > Never**.
   A locked phone cannot listen. Turn the brightness down.
2. Turn on Do Not Disturb. A phone call stops the microphone.
3. Put your headphones on, open the page and tap **Start**. Allow the microphone.
4. You should hear soft beeps in the headphones only.
5. Tap **Test a knock now** and knock once.
6. Leave the page open on the screen, next to the door.

The app must stay on screen. Switching apps, locking the phone or closing the page stops it.
Always keep one normal alarm on another device for days that matter.

## Headphones

An iPhone may move sound to its loudspeaker while the microphone is on, and does not tell
the page. The **headphone guard** plays quiet beeps and listens for them. If the microphone
hears them, the alarm is silenced, including the backup alarm.

- **Bluetooth:** the iPhone may listen through the headphones' own microphone, far from the
  door. The guard is not needed then, because sound follows that microphone. To listen at the
  door, choose the iPhone microphone under **Microphone**. If the sound then moves to the
  speaker, your iPhone cannot use both together: go back to Automatic and test that a knock
  still triggers it. Bluetooth also adds its own delay.
- **Wired:** most dependable, but the cable has to reach.

The guard cannot hear everything. Very loud headphones can still be heard by someone close.

## Development

```
npm start    # http://localhost:8080
npm test
```

The site is served from the `gh-pages` branch: `git push origin main main:gh-pages`.

| File | Purpose |
| --- | --- |
| `js/core.js` | Knock detection, leak detection and the alarm sound |
| `js/worklet.js` | Runs the detection on the audio thread |
| `js/audio.js` | Microphone, playback and headphone guard |
| `js/schedule.js` | Active hours and backup alarm |
| `js/app.js` | Screen, settings and log |

Audio is processed on the device. It is never recorded, saved or uploaded.
