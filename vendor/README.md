# Vendored files

| File | What | Version | License |
| --- | --- | --- | --- |
| `supabase.min.js` | Supabase JS client | see file header | MIT |
| `face-api.js` | `@vladmandic/face-api` (bundled TensorFlow.js, IIFE build) | 1.7.15 | MIT, see `LICENSE-face-api.txt` |
| `models/tiny_face_detector_model*` | face detector weights from the same package | 1.7.15 | MIT |
| `models/face_landmark_68_tiny_model*` | 68-point landmark weights from the same package | 1.7.15 | MIT |

Face detection runs inside the employee's own browser. No picture is sent anywhere for detection.
Files here are served with a one-day cache (`vercel.json`); rename a file if you replace it.
