package expo.modules.backgrounddownloader

/** What a transfer tells about the times it is not moving, for the notification and the app. */
internal interface TransferWaits {
  fun retrying(delayMs: Long) {}

  fun waitingForNetwork() {}

  /** The wait is over and the transfer asks again. */
  fun resumed() {}

  companion object {
    val NONE = object : TransferWaits {}
  }
}
