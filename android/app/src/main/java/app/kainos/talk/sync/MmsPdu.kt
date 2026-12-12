package app.kainos.talk.sync

import java.io.ByteArrayOutputStream

/** OMA MMS 1.2 M-Send.req, WSP multipart/mixed. No subject, slideshow or delivery report. */
internal object MmsPdu {
    fun encode(transaction: String, to: String, jpeg: ByteArray, caption: String): ByteArray =
        ByteArrayOutputStream().apply {
            write(0x8c) // X-Mms-Message-Type
            write(0x80) // m-send-req
            write(0x98) // X-Mms-Transaction-ID
            text(transaction)
            write(0x8d) // X-Mms-MMS-Version
            write(0x92)
            write(0x89) // From
            write(1)
            write(0x81) // insert-address-token
            write(0x97) // To
            text("$to/TYPE=PLMN")
            write(0x84) // Content-Type must end the headers
            write(0xa3) // application/vnd.wap.multipart.mixed
            write(if (caption.isEmpty()) 1 else 2)
            part("photo.jpg", 0x9e, jpeg)
            if (caption.isNotEmpty()) part("caption.txt", 0x83, caption.toByteArray(Charsets.UTF_8))
        }.toByteArray()

    private fun ByteArrayOutputStream.part(name: String, mime: Int, bytes: ByteArray) {
        val headers = ByteArrayOutputStream().apply {
            if (mime == 0x83) {
                write(3) // Content-Type value length
                write(mime) // text/plain
                write(0x81) // charset
                write(0xea) // UTF-8 (106)
            } else {
                write(mime) // image/jpeg
            }
            write(0x8e) // Content-Location
            text(name)
        }
        uintvar(headers.size())
        uintvar(bytes.size)
        headers.writeTo(this)
        write(bytes)
    }

    private fun ByteArrayOutputStream.text(value: String) {
        write(value.toByteArray(Charsets.US_ASCII))
        write(0)
    }

    private fun ByteArrayOutputStream.uintvar(value: Int, more: Boolean = false) {
        if (value >= 128) uintvar(value ushr 7, true)
        write((value and 127) or if (more) 128 else 0)
    }
}
