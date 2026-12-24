// Package push is the server's half of Web Push (docs/specs/L2-push.md): the
// PushSubscription methods, the application server key, what counts as news,
// and the loop that encrypts and delivers it.
//
// A mail becomes a notification in four steps. The sync engine records a
// candidate in the transaction that stores the mail (ArrivalRecorder); the loop
// matches candidates with subscriptions and queues what is due; it claims one
// subscription at a time and reads the mail again, because by then it may have
// been read, moved or deleted; and it encrypts the notification for the phone
// and posts it to a push service, which cannot read it.
//
// The queue holds facts and never a subject, and the endpoint of a phone is a
// secret: it is sealed in the database, and neither it nor its host, nor
// anything of a mail, is ever written to a log or a metric. What is logged is
// the name the operator gave to the push service.
package push
