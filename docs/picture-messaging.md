# Send a picture from Texts

Pair your Android phone and allow SMS access. Choose a default SMS SIM on the phone.
Your carrier must support MMS and may require mobile data or charge for the message.

1. Open **New text** or a conversation with one phone number.
2. Select **Add a picture**, paste a picture, or drop one onto the message box.
3. Check the number in the preview. Add an optional caption of up to 1,000 characters.
4. Select **Send MMS** or **Remove picture**. Your SMS draft stays in its own box.

The desktop accepts one JPEG, PNG, or WebP up to 20 MiB. It converts the picture
to a JPEG up to 1,600 pixels per side and 270,000 bytes. When the SIM reports a smaller
MMS size limit, the phone resizes the picture to fit the complete message. If the picture
and caption still exceed that limit, the phone stops before submitting the message.

Choose **Hide and keep sending** to return to Texts while the phone sends. Changing the paired phone closes any picture preview. Open the picture again to send it through the new phone.

**Sent** means Android reported a successful send. Delivery to the recipient is unconfirmed.
If the link drops or the phone does not answer, check the phone before sending again.
Kainos never retries automatically or sends the caption as a separate SMS.

## Compatibility and storage

Both peers must advertise `sendPicture` on protocol 7. A request carries a fresh UUID,
one number with 7 to 15 digits, a nullable thread key, the JPEG in base64, and the caption.
For existing conversations the phone sends `pictureTo` only for one canonical recipient.
It checks that number again before sending. Groups and notification-only chats have no picture action.

The phone shares a private temporary MMS file with Android. It removes the file after
the sent callback or a two-minute timeout and clears leftovers on startup. The desktop
waits up to 135 seconds for the matching `pictureResult`. Neither app keeps a separate
picture database. Android and the carrier may retain messages in the usual way.
