/** Link-health text, kept here so Central's own i18n files only point at it. */
export const linkHealthEn = {
  email: {
    footer:
      "You are receiving this because you are listed as a contact for {group}. The meeting has not been changed or removed.",
    first: {
      buttonText: "Review the meeting",
      headline: `We tried to join {meeting} on Zoom and could not get in, twice in a row.`,
      instructions: `The meeting is still listed publicly and nothing has been changed. If the meeting has moved to a new Zoom room, you can update the link below. If it is working as usual, you can ignore this email.`,
      subject: "A meeting link on your listing may need updating",
    },
    last: {
      buttonText: "Update the link",
      headline: `{meeting} still did not let anyone in when we checked again.`,
      instructions: `This is the last automatic reminder. Your listing has not been changed and the meeting is still published. Updating the link is what stops these checks from failing.`,
      subject:
        "Second check: a meeting link on your listing still looks broken",
    },
    digest: {
      buttonText: "Review the meetings",
      headline: `We tried to join {count} of your meetings on Zoom and could not get in, twice in a row: {list}.`,
      instructions: `They are still listed publicly and nothing has been changed. If a meeting has moved to a new Zoom room, you can update its link. If one is working as usual, you can ignore it.`,
      lastNote: "For some of them this is the last automatic reminder.",
      lastAll: "This is the last automatic reminder.",
      subjectLast:
        "Second check: {count} meeting links on your listings still look broken",
      more: "{list} and {count} more",
      subject: "{count} meeting links on your listings may need updating",
    },
    footer_many:
      "You are receiving this because you are listed as a contact for {group}. No meeting has been changed or removed.",
  },
  page: {
    details_title: "Conference URL health",
    queued: "Queued: the checker takes this link first in its next run.",
    checking_now: "Checking now: the answer appears here in under a minute.",
    check_after_pause:
      "Zoom needs a pause first. The time this link will be checked is shown under Link health.",
    check_at:
      "Zoom needs a pause first: this link will be checked at {time}. This page updates by itself.",
    waiting_answer:
      "Checking… this page updates by itself when the answer arrives.",
    check_skipped_too_many:
      "You have 5 checks waiting; try again when they finish.",
    kind: {
      address_not_found: "The link's web address does not exist",
      external_meeting:
        "Zoom asks whether to join a meeting on another account",
      host_disclaimer: "Meeting found (host disclaimer)",
      host_inactive: "The meeting's host account is inactive",
      meeting_ended: "Registration closed: the meeting has ended",
      not_found: "Zoom says the meeting link is invalid",
      pre_join: "Meeting found",
      registration_open: "Zoom sends the link to a registration form",
      sign_in_required: "Meeting found (sign-in required)",
      app_only: "Meeting found (opens only in the Zoom app)",
      host_busy: "Meeting found (host is in another meeting)",
      passcode_required: "Meeting found (asks for its passcode)",
    },
    warning_title: "Maybe invalid",
    review_valid: "It works",
    review_invalid: "It’s broken",
    reviewed_valid:
      "Marked working. It stays that way while Zoom shows the same page.",
    reviewed_invalid:
      "Marked broken. The group will be told like any confirmed broken link.",
    review_not_warning: "Only a “maybe invalid” link can be marked by hand.",
    warning_description:
      "Zoom answered with a page only a person can judge. Open the link and decide; nothing was changed.",
    check_now: "Check now",
    checked_url: "Address checked",
    checking: "Checking…",
    check_skipped_recent:
      "That link was checked moments ago, so it was not probed again.",
    check_skipped_busy: "A check on that link is already running.",
    confirmed_since:
      "Confirmed broken since {date}. The meeting still shows publicly, marked as having a problem.",
    confirmed_title: "Confirmed not working",
    confirmed_description:
      "Two checks in a row failed. Fix the link, or ask the group to.",
    description:
      "Links are checked automatically. A link is only called broken after two failed checks in a row.",
    empty: "Nothing needs your attention.",
    failures: "Failed checks in a row",
    history: "Recent checks",
    last_checked: "Last checked",
    last_run: "Last run {date}",
    never_checked: "Not checked yet",
    nobody_to_tell:
      "Confirmed broken with no group representative to email: {count}. Nobody will be told, so these are a person's job.",
    never_run: "No checks have run yet.",
    next_check: "Next check",
    no_link:
      "This meeting has no conference URL, so there is nothing to check.",
    links_checked: "{count} links checked",
    not_checked_count: "{count} not checked yet",
    not_scheduled: "Not scheduled",
    next_asap: "As soon as possible",
    pending_title: "Failed once",
    pending_description:
      "Not broken yet. A second failure in a row is needed before anything changes.",
    status: {
      blocked: "Couldn’t check",
      confirmed: "Broken",
      invalid_format: "Unrecognised link",
      invalid_link: "Failed once",
      maybe_invalid: "Maybe invalid",
      network_error: "Couldn’t check",
      non_zoom: "Not Zoom",
      rate_limited: "Couldn’t check",
      unknown: "Not checked yet",
      valid: "Working",
    },
    still_checking:
      "Not yet checked: {count}. Until they are, an empty list below means nothing has been confirmed broken yet — not that nothing is wrong.",
    sweep_impaired:
      "Zoom refused {percent}% of recent checks ({stopped} of the last {runs} runs gave up early). Until it catches up, a broken link may not appear here yet.",
    summary: {
      warning: "Maybe invalid",
      confirmed: "Confirmed broken",
      pending: "Failed once",
      total: "Links monitored",
      trouble: "Couldn’t be checked",
    },
    title: "Link health",
    trouble_title: "Couldn’t be checked",
    trouble_description:
      "Zoom throttled or blocked the check. That is not evidence about the link, so nothing was changed.",
  },
};

export const linkHealthEs: typeof linkHealthEn = {
  email: {
    footer:
      "Recibes este correo porque figuras como contacto de {group}. La reunión no se ha modificado ni eliminado.",
    first: {
      buttonText: "Revisar la reunión",
      headline: `Intentamos entrar en {meeting} por Zoom y no pudimos, dos veces seguidas.`,
      instructions: `La reunión sigue publicada y no se ha cambiado nada. Si la reunión se ha mudado a otra sala de Zoom, puedes actualizar el enlace abajo. Si funciona con normalidad, puedes ignorar este correo.`,
      subject: "Un enlace de tu listado puede necesitar actualización",
    },
    last: {
      buttonText: "Actualizar el enlace",
      headline: `{meeting} siguió sin dejar entrar a nadie cuando lo comprobamos de nuevo.`,
      instructions: `Este es el último recordatorio automático. Tu listado no ha cambiado y la reunión sigue publicada. Actualizar el enlace es lo que detiene estos fallos.`,
      subject:
        "Segunda comprobación: un enlace de tu listado sigue sin funcionar",
    },
    digest: {
      buttonText: "Revisar las reuniones",
      headline: `Intentamos entrar a {count} de tus reuniones en Zoom y no pudimos, dos veces seguidas: {list}.`,
      instructions: `Siguen publicadas y no se ha cambiado nada. Si una reunión se ha mudado a otra sala de Zoom, puedes actualizar su enlace. Si alguna funciona como siempre, puedes ignorarla.`,
      lastNote:
        "Para algunas de ellas este es el último recordatorio automático.",
      lastAll: "Este es el último recordatorio automático.",
      subjectLast:
        "Segunda comprobación: {count} enlaces de reuniones de tus listados siguen sin funcionar",
      more: "{list} y {count} más",
      subject:
        "{count} enlaces de reuniones de tus listados podrían necesitar actualización",
    },
    footer_many:
      "Recibes este correo porque figuras como contacto de {group}. No se ha modificado ni eliminado ninguna reunión.",
  },
  page: {
    details_title: "Estado de la URL de la conferencia",
    checking_now:
      "Comprobando ahora: la respuesta aparecerá aquí en menos de un minuto.",
    check_after_pause:
      "Zoom necesita una pausa primero. La hora en que se comprobará este enlace aparece en Estado de los enlaces.",
    check_at:
      "Zoom necesita una pausa primero: este enlace se comprobará a las {time}. Esta página se actualiza sola.",
    waiting_answer:
      "Comprobando… esta página se actualiza sola cuando llegue la respuesta.",
    check_skipped_too_many:
      "Tienes 5 comprobaciones en espera; vuelve a intentarlo cuando terminen.",
    queued:
      "En cola: el comprobador revisará este enlace primero en su próxima ejecución.",
    kind: {
      address_not_found: "La dirección web del enlace no existe",
      external_meeting: "Zoom pregunta si unirse a una reunión de otra cuenta",
      host_disclaimer: "Reunión encontrada (aviso del anfitrión)",
      host_inactive: "La cuenta del anfitrión está inactiva",
      meeting_ended: "Inscripción cerrada: la reunión ha terminado",
      not_found: "Zoom dice que el enlace no es válido",
      pre_join: "Reunión encontrada",
      registration_open: "Zoom envía el enlace a un formulario de inscripción",
      sign_in_required: "Reunión encontrada (requiere iniciar sesión)",
      app_only: "Reunión encontrada (solo se abre en la app de Zoom)",
      host_busy: "Reunión encontrada (el anfitrión está en otra reunión)",
      passcode_required: "Reunión encontrada (pide su código de acceso)",
    },
    warning_title: "Quizá no válido",
    review_valid: "Funciona",
    review_invalid: "No funciona",
    reviewed_valid:
      "Marcado como que funciona. Se mantiene así mientras Zoom muestre la misma página.",
    reviewed_invalid:
      "Marcado como roto. Se avisará al grupo como con cualquier enlace confirmado como roto.",
    review_not_warning:
      "Solo un enlace “quizás no válido” se puede marcar a mano.",
    warning_description:
      "Zoom respondió con una página que solo una persona puede juzgar. Abra el enlace y decida; no se cambió nada.",
    check_now: "Comprobar ahora",
    checked_url: "Dirección comprobada",
    checking: "Comprobando…",
    check_skipped_recent:
      "Ese enlace se comprobó hace un momento, así que no se ha vuelto a probar.",
    check_skipped_busy: "Ya hay una comprobación en marcha para ese enlace.",
    confirmed_since:
      "Confirmado como no disponible desde {date}. La reunión sigue publicada, marcada como con problemas.",
    confirmed_title: "Confirmado que no funciona",
    confirmed_description:
      "Dos comprobaciones seguidas han fallado. Corrige el enlace o pídeselo al grupo.",
    description:
      "Los enlaces se comprueban automáticamente. Un enlace solo se marca como roto tras dos comprobaciones fallidas seguidas.",
    empty: "No hay nada que requiera tu atención.",
    failures: "Comprobaciones fallidas seguidas",
    history: "Comprobaciones recientes",
    last_checked: "Última comprobación",
    last_run: "Última ejecución {date}",
    never_checked: "Sin comprobar",
    nobody_to_tell:
      "Confirmados sin representante de grupo a quien escribir: {count}. Nadie será avisado, así que dependen de una persona.",
    never_run: "Todavía no se ha ejecutado ninguna comprobación.",
    next_check: "Próxima comprobación",
    no_link:
      "Esta reunión no tiene URL de conferencia, así que no hay nada que comprobar.",
    links_checked: "{count} enlaces comprobados",
    not_checked_count: "{count} sin comprobar",
    not_scheduled: "Sin programar",
    next_asap: "Lo antes posible",
    pending_title: "Falló una vez",
    pending_description:
      "Todavía no está roto. Hace falta un segundo fallo seguido antes de cambiar nada.",
    status: {
      blocked: "No se pudo comprobar",
      confirmed: "Roto",
      invalid_format: "Enlace no reconocido",
      invalid_link: "Falló una vez",
      maybe_invalid: "Quizá no válido",
      network_error: "No se pudo comprobar",
      non_zoom: "No es Zoom",
      rate_limited: "No se pudo comprobar",
      unknown: "Sin comprobar",
      valid: "Funciona",
    },
    still_checking:
      "Sin comprobar todavía: {count}. Mientras lo estén, una lista vacía abajo significa que todavía no se ha confirmado nada como roto, no que no haya nada mal.",
    sweep_impaired:
      "Zoom rechazó el {percent}% de las comprobaciones recientes ({stopped} de las últimas {runs} ejecuciones terminaron antes de tiempo). Hasta que se ponga al día, un enlace roto puede no aparecer aquí todavía.",
    summary: {
      warning: "Quizá no válido",
      confirmed: "Confirmados como rotos",
      pending: "Falló una vez",
      total: "Enlaces vigilados",
      trouble: "No se pudieron comprobar",
    },
    title: "Estado de los enlaces",
    trouble_title: "No se pudieron comprobar",
    trouble_description:
      "Zoom limitó o bloqueó la comprobación. Eso no dice nada sobre el enlace, así que no se cambió nada.",
  },
};
