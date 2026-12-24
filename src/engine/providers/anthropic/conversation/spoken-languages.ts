/** One language a call can be spoken in, as the service lists it: its tag, its name and its voices. */
export interface SpokenLanguage {
  /** The BCP-47 tag the call sends as its language. */
  readonly code: string;
  readonly name: string;
  readonly voices: readonly LanguageVoice[];
}

/** One voice of a language: its key on the wire and its name as the service shows it. */
export interface LanguageVoice {
  readonly id: string;
  readonly name: string;
}

/** Every language the service speaks a call in, in its order and with its own names. */
export const ANTHROPIC_SPOKEN_LANGUAGES: readonly SpokenLanguage[] = [
  {
    code: "en",
    name: "English",
    voices: [
      { id: "buttery", name: "Buttery" },
      { id: "airy", name: "Airy" },
      { id: "mellow", name: "Mellow" },
      { id: "glassy", name: "Glassy" },
      { id: "rounded", name: "Rounded" },
    ],
  },
  {
    code: "en-IN",
    name: "English (India)",
    voices: [
      { id: "buttery", name: "Buttery" },
      { id: "airy", name: "Airy" },
      { id: "mellow", name: "Mellow" },
      { id: "glassy", name: "Glassy" },
      { id: "rounded", name: "Rounded" },
    ],
  },
  {
    code: "en-GB",
    name: "English (United Kingdom)",
    voices: [
      { id: "buttery", name: "Buttery" },
      { id: "airy", name: "Airy" },
      { id: "mellow", name: "Mellow" },
      { id: "glassy", name: "Glassy" },
      { id: "rounded", name: "Rounded" },
    ],
  },
  {
    code: "am",
    name: "Amharic",
    voices: [
      { id: "am-c", name: "ለስላሳ" },
      { id: "am-b", name: "ግልጽ" },
    ],
  },
  {
    code: "ar",
    name: "Arabic",
    voices: [{ id: "ar-a", name: "صافٍ" }],
  },
  {
    code: "be",
    name: "Belarusian",
    voices: [
      { id: "be-c", name: "Мяккі" },
      { id: "be-b", name: "Ясны" },
    ],
  },
  {
    code: "bs",
    name: "Bosnian",
    voices: [
      { id: "bs-b", name: "Jasan" },
      { id: "bs-a", name: "Blag" },
    ],
  },
  {
    code: "bg",
    name: "Bulgarian",
    voices: [
      { id: "bg-b", name: "Мек" },
      { id: "bg-d", name: "Ясен" },
    ],
  },
  {
    code: "yue",
    name: "Cantonese",
    voices: [
      { id: "yue-seonhau", name: "醇厚" },
      { id: "yue-mingloeng", name: "明亮" },
    ],
  },
  {
    code: "ca",
    name: "Catalan",
    voices: [
      { id: "ca-b", name: "Suau" },
      { id: "ca-c", name: "Clara" },
    ],
  },
  {
    code: "zh-CN",
    name: "Chinese (Mandarin)",
    voices: [
      { id: "zh-CN-rouhe", name: "柔和" },
      { id: "zh-CN-mingkuai", name: "明快" },
    ],
  },
  {
    code: "hr",
    name: "Croatian",
    voices: [
      { id: "hr-a", name: "Blag" },
      { id: "hr-d", name: "Jasan" },
    ],
  },
  {
    code: "cs",
    name: "Czech",
    voices: [
      { id: "cs-c", name: "Jemný" },
      { id: "cs-a", name: "Jasný" },
    ],
  },
  {
    code: "da",
    name: "Danish",
    voices: [
      { id: "da-a", name: "Blid" },
      { id: "da-d", name: "Klar" },
    ],
  },
  {
    code: "nl",
    name: "Dutch",
    voices: [
      { id: "nl-d", name: "Helder" },
      { id: "nl-b", name: "Zacht" },
    ],
  },
  {
    code: "arz",
    name: "Egyptian Arabic",
    voices: [
      { id: "arz-b", name: "صافي" },
      { id: "arz-d", name: "ناعم" },
    ],
  },
  {
    code: "et",
    name: "Estonian",
    voices: [
      { id: "et-b", name: "Selge" },
      { id: "et-a", name: "Mahe" },
    ],
  },
  {
    code: "fi",
    name: "Finnish",
    voices: [
      { id: "fi-a", name: "Kirkas" },
      { id: "fi-d", name: "Pehmeä" },
    ],
  },
  {
    code: "fr",
    name: "French",
    voices: [
      { id: "fr-douce", name: "Douce" },
      { id: "fr-claire", name: "Claire" },
    ],
  },
  {
    code: "fr-CA",
    name: "French (Canada)",
    voices: [
      { id: "fr-CA-douce", name: "Douce" },
      { id: "fr-CA-claire", name: "Claire" },
    ],
  },
  {
    code: "de",
    name: "German",
    voices: [
      { id: "de-hell", name: "Hell" },
      { id: "de-sanft", name: "Sanft" },
    ],
  },
  {
    code: "de-AT",
    name: "German (Austria)",
    voices: [
      { id: "de-AT-hell", name: "Hell" },
      { id: "de-AT-sanft", name: "Sanft" },
    ],
  },
  {
    code: "el",
    name: "Greek",
    voices: [
      { id: "el-a", name: "Απαλή" },
      { id: "el-d", name: "Καθαρή" },
    ],
  },
  {
    code: "he",
    name: "Hebrew",
    voices: [
      { id: "he-b", name: "צלול" },
      { id: "he-a", name: "רך" },
    ],
  },
  {
    code: "hi",
    name: "Hindi",
    voices: [
      { id: "hi-shant", name: "शांत" },
      { id: "hi-ujjwal", name: "उज्ज्वल" },
    ],
  },
  {
    code: "hu",
    name: "Hungarian",
    voices: [
      { id: "hu-b", name: "Lágy" },
      { id: "hu-a", name: "Tiszta" },
    ],
  },
  {
    code: "id",
    name: "Indonesian",
    voices: [
      { id: "id-lembut", name: "Lembut" },
      { id: "id-ringan", name: "Ringan" },
    ],
  },
  {
    code: "it",
    name: "Italian",
    voices: [
      { id: "it-dolce", name: "Dolce" },
      { id: "it-chiara", name: "Chiara" },
    ],
  },
  {
    code: "ja",
    name: "Japanese",
    voices: [
      { id: "ja-maroyaka", name: "まろやか" },
      { id: "ja-akarui", name: "明るい" },
    ],
  },
  {
    code: "kn",
    name: "Kannada",
    voices: [
      { id: "kn-d", name: "ಮೃದು" },
      { id: "kn-b", name: "ಸ್ಪಷ್ಟ" },
    ],
  },
  {
    code: "ko",
    name: "Korean",
    voices: [
      { id: "ko-balgeun", name: "밝은" },
      { id: "ko-chabunhan", name: "차분한" },
    ],
  },
  {
    code: "lv",
    name: "Latvian",
    voices: [
      { id: "lv-c", name: "Maiga" },
      { id: "lv-d", name: "Skaidra" },
    ],
  },
  {
    code: "mk",
    name: "Macedonian",
    voices: [
      { id: "mk-a", name: "Мек" },
      { id: "mk-d", name: "Јасен" },
    ],
  },
  {
    code: "ms",
    name: "Malay",
    voices: [
      { id: "ms-a", name: "Lembut" },
      { id: "ms-c", name: "Jernih" },
    ],
  },
  {
    code: "mr",
    name: "Marathi",
    voices: [
      { id: "mr-d", name: "मृदू" },
      { id: "mr-b", name: "स्पष्ट" },
    ],
  },
  {
    code: "no",
    name: "Norwegian",
    voices: [
      { id: "no-c", name: "Klar" },
      { id: "no-a", name: "Myk" },
    ],
  },
  {
    code: "fa",
    name: "Persian",
    voices: [
      { id: "fa-d", name: "ملایم" },
      { id: "fa-c", name: "روشن" },
    ],
  },
  {
    code: "pl",
    name: "Polish",
    voices: [
      { id: "pl-b", name: "Łagodny" },
      { id: "pl-d", name: "Jasny" },
    ],
  },
  {
    code: "pt",
    name: "Portuguese",
    voices: [
      { id: "pt-BR-clara", name: "Clara" },
      { id: "pt-BR-suave", name: "Suave" },
    ],
  },
  {
    code: "pt-BR",
    name: "Portuguese (Brazil)",
    voices: [
      { id: "pt-BR-clara", name: "Clara" },
      { id: "pt-BR-suave", name: "Suave" },
    ],
  },
  {
    code: "pt-PT",
    name: "Portuguese (Portugal)",
    voices: [
      { id: "pt-PT-clara", name: "Clara" },
      { id: "pt-PT-suave", name: "Suave" },
    ],
  },
  {
    code: "ro",
    name: "Romanian",
    voices: [
      { id: "ro-a", name: "Clară" },
      { id: "ro-d", name: "Blândă" },
    ],
  },
  {
    code: "ru",
    name: "Russian",
    voices: [
      { id: "ru-zvonkiy", name: "Звонкий" },
      { id: "ru-myagkiy", name: "Мягкий" },
    ],
  },
  {
    code: "sr",
    name: "Serbian",
    voices: [
      { id: "sr-a", name: "Благ" },
      { id: "sr-d", name: "Јасан" },
    ],
  },
  {
    code: "sk",
    name: "Slovak",
    voices: [
      { id: "sk-b", name: "Jemný" },
      { id: "sk-d", name: "Jasný" },
    ],
  },
  {
    code: "sl",
    name: "Slovenian",
    voices: [
      { id: "sl-b", name: "Nežen" },
      { id: "sl-d", name: "Jasen" },
    ],
  },
  {
    code: "es",
    name: "Spanish",
    voices: [
      { id: "es-suave", name: "Suave" },
      { id: "es-clara", name: "Clara" },
    ],
  },
  {
    code: "es-419",
    name: "Spanish (Latin America)",
    voices: [
      { id: "es-419-clara", name: "Clara" },
      { id: "es-419-suave", name: "Suave" },
    ],
  },
  {
    code: "sw",
    name: "Swahili",
    voices: [
      { id: "sw-b", name: "Laini" },
      { id: "sw-a", name: "Angavu" },
    ],
  },
  {
    code: "sv",
    name: "Swedish",
    voices: [
      { id: "sv-c", name: "Mjuk" },
      { id: "sv-b", name: "Klar" },
    ],
  },
  {
    code: "tl",
    name: "Tagalog",
    voices: [
      { id: "tl-c", name: "Malumanay" },
      { id: "tl-d", name: "Malinaw" },
    ],
  },
  {
    code: "ta",
    name: "Tamil",
    voices: [
      { id: "ta-a", name: "மென்மையான" },
      { id: "ta-b", name: "தெளிவான" },
    ],
  },
  {
    code: "te",
    name: "Telugu",
    voices: [
      { id: "te-b", name: "స్పష్టమైన" },
      { id: "te-d", name: "మృదువైన" },
    ],
  },
  {
    code: "th",
    name: "Thai",
    voices: [
      { id: "th-a", name: "สดใส" },
      { id: "th-c", name: "นุ่มนวล" },
    ],
  },
  {
    code: "tr",
    name: "Turkish",
    voices: [
      { id: "tr-yumusak", name: "Yumuşak" },
      { id: "tr-parlak", name: "Parlak" },
    ],
  },
  {
    code: "uk",
    name: "Ukrainian",
    voices: [
      { id: "uk-yaskravyi", name: "Яскравий" },
      { id: "uk-lahidnyi", name: "Лагідний" },
    ],
  },
  {
    code: "ur",
    name: "Urdu",
    voices: [
      { id: "ur-b", name: "صاف" },
      { id: "ur-c", name: "نرم" },
    ],
  },
];
