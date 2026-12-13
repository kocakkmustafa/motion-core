import 'lesson_json.dart';

/// Music-specific part of a lesson, stored under `extensions.music`.
///
/// Unknown-key policy: strict. Any key outside the documented set is a
/// `ContentErrorCode.schema` failure. [practice] is validated shallowly
/// (required keys present); deeper drill/pass rules stay in the app.
final class MusicLessonExtension {
  const MusicLessonExtension({
    required this.course,
    required this.level,
    required this.referenceAudio,
    required this.practice,
    required this.fallback,
    this.repertoire,
  });

  /// Course code (for example `gtr`, `voc`, `pno`, `ear`).
  final String course;
  final int level;
  final Map<String, Object?> referenceAudio;
  final Map<String, Object?> practice;
  final String fallback;
  final String? repertoire;

  static const Set<String> _required = {
    'course',
    'level',
    'referenceAudio',
    'practice',
    'fallback',
  };
  static const Set<String> _optional = {'repertoire'};
  static const Set<String> _practiceRequired = {
    'measurement',
    'engineSteps',
    'task',
    'pass',
  };

  factory MusicLessonExtension.fromJson(Object? json) {
    final m = lessonObject(json, _required, optional: _optional);
    final level = m['level'];
    if (level is! int || level < 1) lessonSchemaFail();
    final audio = lessonObject(
      m['referenceAudio'],
      {'kinds'},
      optional: {'brief'},
    );
    lessonStrings(audio['kinds']);
    if (audio['brief'] != null) lessonText(audio['brief']);
    final practice = m['practice'];
    if (practice is! Map<String, Object?> ||
        !practice.keys.toSet().containsAll(_practiceRequired)) {
      lessonSchemaFail();
    }
    lessonStrings(practice['measurement']);
    lessonStrings(practice['engineSteps']);
    lessonText(practice['task']);
    return MusicLessonExtension(
      course: lessonString(m['course']),
      level: level,
      referenceAudio: freezeJson(audio)! as Map<String, Object?>,
      practice: freezeJson(practice)! as Map<String, Object?>,
      fallback: lessonString(m['fallback']),
      repertoire: m['repertoire'] == null
          ? null
          : lessonString(m['repertoire']),
    );
  }

  Map<String, Object?> toJson() => {
    'course': course,
    'level': level,
    'referenceAudio': referenceAudio,
    'practice': practice,
    'fallback': fallback,
    if (repertoire != null) 'repertoire': repertoire,
  };
}
