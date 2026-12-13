import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:motion_content/motion_content.dart';
import 'package:test/test.dart';

Uint8List bytes(Object? value) =>
    Uint8List.fromList(utf8.encode(jsonEncode(value)));

Map<String, Object?> minimal() => {
  'id': 'demo-001',
  'title': {'en': 'Title', 'tr': 'Baslik'},
  'goal': {'en': 'Goal'},
  'explanation': [
    {'en': 'One'},
  ],
  'minutes': 5,
  'prerequisites': <String>[],
  'safety': <String>[],
  'selfCheck': <Object?>[],
  'commonErrors': <Object?>[],
  'adaptation': {'en': 'Adapt'},
  'expertPending': false,
};

Map<String, Object?> validMusic() => {
  'course': 'gtr',
  'level': 1,
  'referenceAudio': {
    'kinds': ['S'],
    'brief': {'en': 'Brief'},
  },
  'practice': {
    'measurement': ['M'],
    'engineSteps': ['A1'],
    'task': {'en': 'Task'},
    'pass': {'levelDefault': true},
  },
  'fallback': 'selfCheck',
};

Map<String, Object?> withMusic(Map<String, Object?> music) =>
    minimal()..['extensions'] = {'music': music};

ContentErrorCode failure(Object? value) {
  try {
    MotionLessonEnvelope.decode(bytes(value));
  } on ContentException catch (error) {
    return error.error.code;
  }
  throw StateError('Expected rejection');
}

ContentErrorCode musicFailure(Map<String, Object?> music) {
  try {
    MusicLessonExtension.fromEnvelope(
      MotionLessonEnvelope.decode(bytes(withMusic(music))),
    );
  } on ContentException catch (error) {
    return error.error.code;
  }
  throw StateError('Expected rejection');
}

Uint8List fixture(String name) =>
    File('test/fixtures/lessons/$name.json').readAsBytesSync();

/// Rebuilds the flat Ostinato shape from a split result.
Map<String, Object?> reflatten(MotionLessonEnvelope lesson) {
  final flat = Map<String, Object?>.of(lesson.toJson())..remove('extensions');
  final music = MusicLessonExtension.fromEnvelope(lesson)!.toJson()
    ..remove('course')
    ..remove('level');
  return flat..addAll(music);
}

void main() {
  test('lesson without any extension parses and has no music extension', () {
    final lesson = MotionLessonEnvelope.decode(bytes(minimal()));
    expect(lesson.id, 'demo-001');
    expect(lesson.title['tr'], 'Baslik');
    expect(lesson.minutes, 5);
    expect(lesson.extensions, isEmpty);
    expect(lesson.extension('music'), isNull);
    expect(MusicLessonExtension.fromEnvelope(lesson), isNull);
  });

  test('round trip is stable', () {
    final first = MotionLessonEnvelope.decode(bytes(minimal()));
    final second = MotionLessonEnvelope.decode(bytes(first.toJson()));
    expect(second.toJson(), first.toJson());
    expect(jsonEncode(second.toJson()), jsonEncode(first.toJson()));
  });

  test('unknown extension is preserved verbatim', () {
    final source = minimal()
      ..['extensions'] = {
        'chess': {
          'opening': 'e4',
          'depth': 3,
          'moves': [1, 2],
        },
      };
    final lesson = MotionLessonEnvelope.decode(bytes(source));
    expect((source['extensions']! as Map)['chess'], lesson.extension('chess'));
    expect(MusicLessonExtension.fromEnvelope(lesson), isNull);
    final again = MotionLessonEnvelope.decode(bytes(lesson.toJson()));
    expect(again.toJson(), lesson.toJson());
  });

  test('extensions: {} is accepted and dropped on re-encode (documented)', () {
    final lesson = MotionLessonEnvelope.decode(
      bytes(minimal()..['extensions'] = <String, Object?>{}),
    );
    expect(lesson.extensions, isEmpty);
    expect(lesson.toJson().containsKey('extensions'), isFalse);
  });

  test('envelope has no value equality; toJson is the comparison', () {
    final a = MotionLessonEnvelope.decode(bytes(minimal()));
    final b = MotionLessonEnvelope.decode(bytes(minimal()));
    expect(a.toJson(), b.toJson());
  });

  test('unknown top-level key is rejected as schema error', () {
    expect(failure(minimal()..['surprise'] = 1), ContentErrorCode.schema);
  });

  test('missing required key, bad minutes and empty text are rejected', () {
    expect(failure(minimal()..remove('goal')), ContentErrorCode.schema);
    expect(failure(minimal()..['minutes'] = 0), ContentErrorCode.schema);
    expect(failure(minimal()..['minutes'] = -3), ContentErrorCode.schema);
    expect(
      failure(minimal()..['title'] = {'en': ' '}),
      ContentErrorCode.schema,
    );
    expect(
      failure(minimal()..['title'] = <String, String>{}),
      ContentErrorCode.schema,
    );
  });

  test('wrong types are rejected', () {
    expect(failure(minimal()..['minutes'] = 'five'), ContentErrorCode.schema);
    expect(
      failure(minimal()..['expertPending'] = 'no'),
      ContentErrorCode.schema,
    );
    expect(failure(minimal()..['extensions'] = [1]), ContentErrorCode.schema);
    expect(failure([1, 2]), ContentErrorCode.schema);
    expect(failure('text'), ContentErrorCode.schema);
  });

  test('extension values must be objects', () {
    expect(
      failure(minimal()..['extensions'] = {'chess': 'e4'}),
      ContentErrorCode.schema,
    );
    expect(
      failure(minimal()..['extensions'] = {'chess': null}),
      ContentErrorCode.schema,
    );
  });

  test('explicit null on optional keys is rejected (not silently dropped)', () {
    expect(failure(minimal()..['extensions'] = null), ContentErrorCode.schema);
    expect(failure(minimal()..['legacy'] = null), ContentErrorCode.schema);
    expect(
      musicFailure(validMusic()..['repertoire'] = null),
      ContentErrorCode.schema,
    );
    expect(
      musicFailure(validMusic()..['legacy'] = null),
      ContentErrorCode.schema,
    );
    final audio = validMusic()
      ..['referenceAudio'] = {'kinds': <String>[], 'brief': null};
    expect(musicFailure(audio), ContentErrorCode.schema);
  });

  test('envelope no longer knows legacy; it is a music key', () {
    expect(failure(minimal()..['legacy'] = 'R: x'), ContentErrorCode.schema);
    final lesson = MotionLessonEnvelope.decode(
      bytes(withMusic(validMusic()..['legacy'] = 'R: x')),
    );
    expect(MusicLessonExtension.fromEnvelope(lesson)!.legacy, 'R: x');
  });

  test('duplicate JSON key is rejected by the strict decoder', () {
    final raw = Uint8List.fromList(utf8.encode('{"id":"a","id":"b"}'));
    expect(
      () => MotionLessonEnvelope.decode(raw),
      throwsA(
        isA<ContentException>().having(
          (e) => e.error.code,
          'code',
          ContentErrorCode.duplicateJsonKey,
        ),
      ),
    );
  });

  group('music extension', () {
    test('a fully valid object parses', () {
      final lesson = MotionLessonEnvelope.decode(
        bytes(withMusic(validMusic())),
      );
      final music = MusicLessonExtension.fromEnvelope(lesson)!;
      expect(music.course, 'gtr');
      expect(music.toJson(), validMusic());
    });

    test('unknown key beside an otherwise valid object is rejected', () {
      expect(
        musicFailure(validMusic()..['bogus'] = 1),
        ContentErrorCode.schema,
      );
    });

    test('unknown or missing key inside referenceAudio is rejected', () {
      expect(
        musicFailure(
          validMusic()..['referenceAudio'] = {'kinds': <String>[], 'x': 1},
        ),
        ContentErrorCode.schema,
      );
      expect(
        musicFailure(validMusic()..['referenceAudio'] = <String, Object?>{}),
        ContentErrorCode.schema,
      );
    });

    test('level below 1, missing pass and bad pass type are rejected', () {
      expect(
        musicFailure(validMusic()..['level'] = 0),
        ContentErrorCode.schema,
      );
      final noPass = validMusic();
      (noPass['practice']! as Map<String, Object?>).remove('pass');
      expect(musicFailure(noPass), ContentErrorCode.schema);
      final badPass = validMusic();
      (badPass['practice']! as Map<String, Object?>)['pass'] = 'yes';
      expect(musicFailure(badPass), ContentErrorCode.schema);
    });

    test('Ostinato minutes rule 2-30 lives in the music extension', () {
      final one = MotionLessonEnvelope.decode(
        bytes(withMusic(validMusic())..['minutes'] = 1),
      );
      expect(one.minutes, 1);
      expect(
        () => MusicLessonExtension.fromEnvelope(one),
        throwsA(isA<ContentException>()),
      );
      final ok = MotionLessonEnvelope.decode(
        bytes(withMusic(validMusic())..['minutes'] = 30),
      );
      expect(MusicLessonExtension.fromEnvelope(ok), isNotNull);
    });
  });

  for (final name in ['gtr-s1-m01-01', 'gtr-s1-m02-02']) {
    test('real Ostinato lesson $name splits into envelope + music', () {
      final lesson = MusicLessonExtension.splitFlat(fixture(name));
      final music = MusicLessonExtension.fromEnvelope(lesson)!;
      expect(lesson.id, name);
      expect(lesson.minutes, inInclusiveRange(2, 30));
      expect(music.course, 'gtr');
      expect(music.level, 1);
      expect(lesson.toJson().containsKey('practice'), isFalse);
      expect(lesson.toJson().containsKey('fallback'), isFalse);
      expect(lesson.toJson().containsKey('legacy'), isFalse);
      // split -> flat is deeply equal to the source JSON
      expect(reflatten(lesson), jsonDecode(utf8.decode(fixture(name))));
      // gidis-donus
      final again = MotionLessonEnvelope.decode(bytes(lesson.toJson()));
      expect(again.toJson(), lesson.toJson());
    });
  }

  test('split keeps tempo of a measured lesson', () {
    final lesson = MusicLessonExtension.splitFlat(fixture('gtr-s1-m02-02'));
    final practice = MusicLessonExtension.fromEnvelope(lesson)!.practice;
    expect(practice['sequence'], isA<String>());
    expect(practice['tempo'], {'open': 50, 'target': 60});
  });

  test('decoded lessons are deeply unmodifiable', () {
    final lesson = MusicLessonExtension.splitFlat(fixture('gtr-s1-m02-02'));
    final music = MusicLessonExtension.fromEnvelope(lesson)!;
    expect(() => lesson.title['x'] = 'y', throwsUnsupportedError);
    expect(() => lesson.explanation.add({'en': 'x'}), throwsUnsupportedError);
    expect(
      () => (lesson.extensions['music']! as Map<String, Object?>)['a'] = 1,
      throwsUnsupportedError,
    );
    expect(() => music.practice['x'] = 1, throwsUnsupportedError);
    expect(
      () => (music.practice['tempo']! as Map<String, Object?>)['open'] = 1,
      throwsUnsupportedError,
    );
  });

  test('splitFlat rejects non-music ids and non-object roots', () {
    expect(
      () => MusicLessonExtension.splitFlat(bytes([1])),
      throwsA(isA<ContentException>()),
    );
    expect(
      () => MusicLessonExtension.splitFlat(bytes(minimal())),
      throwsA(isA<ContentException>()),
    );
  });
}
