# Privacy

linkward has no server, no account, and no analytics, and it sends nothing over
the network itself. What it stores is kept by your browser. Most of that is in
the browser's sync storage, which the browser copies to your other signed-in
browsers if its sync is switched on: see "What it stores".

## What it looks at

While the feature is switched on, linkward sees the **address of a page that is
about to open in a newly created tab**, and only long enough to decide whether
to ask you about it. It looks at nothing else on the page: no content, no form
data, no cookies, no history.

It needs access to all websites for one reason: it cannot know in advance which
address another application is going to hand over. There is no narrower
permission that would work.

## What it stores

In your browser's **sync** storage, so they follow you between your own
signed-in browsers when the browser's sync is on:

- your settings: whether the feature is on, your never-ask list, what the
  picker does with its "remember" box, whether bookmarks are asked about, and
  which other browsers the picker shows;
- any per-site choices you asked it to remember: the host, the name of the
  container you chose, and the id that container has in the browser that
  stored the choice.

In **local** storage, on this machine only:

- the container you chose last, because a container id means a different
  container on a different machine.

In **session** storage, which the browser holds in memory and empties when it
closes:

- when the browser last came to the front. That is how linkward tells a link
  handed over by another application from a bookmark you opened yourself.

No list of the links you opened is kept. A choice you asked to be remembered
stores the **host**, not the address.

If you also use container commander, one thing it said is kept until the browser
closes:

- the hosts it last said it routes, and when it said so — in **session** storage,
  which the browser holds in memory only. "What it sends" says what that is for.

## What it sends

Nothing over the network. There is no network code in this extension.

It does send one message **on your machine**, to two other add-ons by fixed id:
`container-commander@sapn95.github.io` and `beeline@sapn95.github.io`. The message
is the word `cc:ping` and nothing else. What comes back, and what linkward answers
when one of them asks the same question, is whether it is currently set to reopen
links and which hosts you have pinned to a container — so that either settings
page can tell you when two add-ons are both moving your links and opening two tabs
for every one. No address you visited and no choice you made is in it. A host on
your never-ask list is left out, because linkward does not act on it.

linkward keeps the last answer it was given, which is the list of hosts the other
add-on routes, in session storage. The browser holds that in memory and empties it
when it closes. It is needed for the first link after the browser has unloaded
linkward's background page, when the other add-on has not been asked again yet.

If neither add-on is installed nothing is sent anywhere, and nothing else can ask:
a message from any other id is ignored without a reply.

If you switch on **Other browsers**, it also sends messages to one program on your
machine: the helper you installed yourself with `native/install.sh`, reached under
the fixed name `ch.sapn.linkward`. Three messages exist and no others. One asks
which browsers are installed. One asks for the icons of those browsers, and carries
the application paths the helper itself had just reported. The third says "open
this link in that one", and carries only the link you were already about to open
and one of those paths. The helper reads no page, stores nothing and makes no
network request of its own.

Firefox asks for the `nativeMessaging` permission when you tick that box, not when
you install the add-on, and the helper only answers this one extension id. Without
the helper installed, nothing is sent and the picker shows no browsers.

## Turning it off

Unticking the setting hands the website access back to the browser
(`permissions.remove`), and no listener is registered while it is absent. You
can also revoke it yourself in your browser's own add-on settings; linkward
checks what the browser actually grants rather than what it stored, so the
switch tells you the truth either way.

## Questions

<https://github.com/sapn95/linkward/issues>
