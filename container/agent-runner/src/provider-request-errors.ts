export class ProviderRequestRejectedError extends Error {}

/** The opening batch has not reached the provider and can safely be claimed again. */
export class ProviderAdmissionDeferredError extends ProviderRequestRejectedError {}
